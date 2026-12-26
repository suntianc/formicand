import test from "node:test";
import assert from "node:assert/strict";
import { createProgramCatalog } from "../web/assets/controllers/local-programs.js";
import {
  apiSources,
  createRecentModels,
  findModel,
  modelEffort,
  modelLogo,
  programSources
} from "../web/assets/controllers/model-sources.js";

const localModel = {
  id: "shared",
  name: "Same",
  profileId: "local:codex#shared",
  levels: ["low", "high"],
  defaultEffort: "low"
};
const ready = {
  program: "codex",
  status: "ready",
  loggedIn: true,
  models: [localModel],
  limits: [{ usedPercent: 85 }]
};
const api = apiSources({
  providers: [
    {
      id: "relay",
      name: "Relay",
      models: [{ id: "shared", profileId: "relay#shared", levels: ["medium", "high"] }]
    }
  ]
});

test("a row inside one source shows its model's own mark and falls back to the source", () => {
  const mark = (source, id, name) => /data-logo="([^"]+)"/.exec(modelLogo({ source, id, name }, 15))[1];
  const antigravity = { program: "antigravity" };
  assert.equal(mark(antigravity, "gemini-helium", "Gemini Helium"), "gemini");
  assert.equal(mark(antigravity, "claude-opus", "Claude Opus"), "claude");
  assert.equal(mark(antigravity, "gpt-oss", "GPT-OSS"), "openai");
  assert.equal(mark(antigravity, "orchestrator", "Orchestrator (Neon)"), "antigravity");
  assert.equal(mark({ program: "claude" }, "opus", "Opus"), "claude");
  const relay = { name: "Relay" };
  assert.equal(mark(relay, "openai/gpt-6", "GPT-6"), "openai");
  assert.equal(mark(relay, "anthropic/claude-opus", "Claude Opus"), "claude");
  assert.equal(mark(relay, "house-model", "House model"), "generic");
});

test("recent selections follow the connected computer, reject corrupt entries and never substitute an identically named API model", () => {
  let backend = "first";
  const saved = new Map();
  const storage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const recent = createRecentModels(storage, () => backend);
  const local = programSources([ready]);
  recent.remember(local[0].models[0], "medium");
  assert.equal(recent.list(local)[0].level, "low");
  assert.deepEqual(recent.list(api), []);
  backend = "second";
  assert.deepEqual(recent.list(local), []);
  recent.remember(api[0].models[0], "medium");
  backend = "first";
  const key = [...saved.keys()][0];
  const [item] = JSON.parse(saved.get(key));
  assert.deepEqual(item, { source: "local:codex", model: "shared", level: "low" });
  saved.set(
    key,
    JSON.stringify([
      null,
      { level: "high" },
      { ...item, level: "bogus" },
      item,
      item,
      { ...item, level: "high" }
    ])
  );
  assert.deepEqual(
    recent.list(local).map((row) => row.level),
    ["low"]
  );
  for (const unavailable of [
    { ...ready, status: "not_logged_in" },
    { ...ready, settings: { enabled: false } },
    { ...ready, models: [{ ...localModel, hidden: true }] },
    { ...ready, models: [{ ...localModel, levels: ["high"] }] }
  ])
    assert.deepEqual(recent.list([...programSources([unavailable]), ...api]), []);
  saved.set(key, "{invalid");
  assert.deepEqual(recent.list(local), []);
  storage.setItem = () => {
    throw new Error("full");
  };
  recent.remember(local[0].models[0], "high");
  assert.equal(recent.list(local)[0].level, "high");
});

test("recents persist no reasoning and the Off default separately from an explicit Off choice", () => {
  const sources = apiSources({
    providers: [
      {
        id: "relay",
        name: "Relay",
        models: [
          { id: "plain", supportsReasoningEffort: false },
          { id: "optional", levels: ["off", "low", "high"], reasoningEffort: "off" }
        ]
      }
    ]
  });
  let saved;
  const storage = {
    getItem: () => saved,
    setItem: (_, value) => {
      saved = value;
    }
  };
  const recent = createRecentModels(storage, () => "host");
  const [plain, optional] = sources[0].models;
  recent.remember(plain, "off");
  recent.remember(optional, null);
  assert.deepEqual(JSON.parse(saved), [
    { source: "api:relay", model: "optional", level: null },
    { source: "api:relay", model: "plain", level: null }
  ]);
  const reopened = createRecentModels(storage, () => "host");
  assert.deepEqual(reopened.list(sources), [
    { entry: optional, level: null },
    { entry: plain, level: null }
  ]);
  reopened.remember(optional, "off");
  assert.deepEqual(reopened.list(sources), [{ entry: plain, level: null }]);
  assert.deepEqual(reopened.list(sources, { allowOff: true }), [
    { entry: optional, level: "off" },
    { entry: plain, level: null }
  ]);
});

test("legacy Off recents are recovered only for models without reasoning levels", () => {
  const sources = apiSources({
    models: ["plain", "optional", "retired"],
    levels: {
      plain: { levels: ["off"] },
      optional: { levels: ["off", "low", "high"] },
      retired: { levels: ["low", "high"] }
    }
  });
  const saved = JSON.stringify(
    ["plain", "optional", "retired", "missing"].map((model) => ({
      source: "api:default",
      model,
      level: "off"
    }))
  );
  const recent = createRecentModels({ getItem: () => saved }, () => "host");
  const [plain, optional] = sources[0].models;
  assert.deepEqual(recent.list(sources), [{ entry: plain, level: null }]);
  assert.deepEqual(recent.list(sources, { allowOff: true }), [
    { entry: plain, level: null },
    { entry: optional, level: "off" }
  ]);
});

test("search retains aliases and stable ids even if two models on a provider have the same display name", () => {
  const group = apiSources({
    providers: [
      {
        id: "relay",
        name: "Vendor",
        models: [
          { id: "one", name: "Alias", profileId: "relay#one", levels: ["low", "high"] },
          { id: "two", name: "Alias", profileId: "relay#two", levels: [] }
        ]
      }
    ]
  });
  assert.deepEqual(
    group[0].models.map((item) => item.name),
    ["one", "two"]
  );
  const match = findModel(group, { profileId: "relay#two" });
  assert.ok(match.terms.includes("alias"));
  assert.equal(modelEffort(match, "medium"), null);
  assert.equal(findModel(group, { profileId: "missing", model: "one" }), undefined);
});

test("a redetection keeps the last result and quota, ignores a stale response and only listens while needed", async () => {
  let backend = "first";
  const requests = [],
    failures = [];
  const catalog = createProgramCatalog({
    api: (url, options) => {
      const request = Promise.withResolvers();
      requests.push({ url, options, ...request });
      return request.promise;
    },
    identity: () => backend,
    showToast: (message) => failures.push(message)
  });
  let reads = 0;
  const close = catalog.watch(() => {
    reads++;
  });
  requests[0].resolve({ programs: [ready] });
  await requests[0].promise;
  assert.equal(reads, 1);
  const original = catalog.current()[0];
  const refresh = catalog.refresh("codex");
  assert.deepEqual(requests[1].options.json, { program: "codex" });
  assert.equal(catalog.current()[0].models, original.models);
  requests[1].resolve({ programs: [{ program: "codex", status: "unknown", refreshing: true, models: [] }] });
  await refresh;
  assert.equal(catalog.current()[0].models, original.models);
  assert.deepEqual(catalog.current()[0].limits, ready.limits);
  assert.equal(catalog.current()[0].refreshing, true);
  catalog.changed();
  catalog.changed();
  requests[3].resolve({ programs: [{ ...ready, models: [{ ...localModel, name: "Updated" }] }] });
  await requests[3].promise;
  requests[2].resolve({ programs: [ready] });
  await requests[2].promise;
  assert.equal(catalog.current()[0].models[0].name, "Updated");
  const retry = catalog.refresh("codex");
  requests[4].reject(new Error("disconnected"));
  await retry;
  assert.equal(catalog.current()[0].models[0].name, "Updated");
  assert.equal(catalog.current()[0].refreshing, false);
  assert.equal(catalog.current()[0].limits, undefined);
  assert.equal(catalog.list()[0].limits, undefined);
  assert.deepEqual(failures, ["disconnected"]);
  catalog.changed();
  backend = "second";
  requests[5].resolve({ programs: [ready] });
  await requests[5].promise;
  assert.ok(catalog.current().every((s) => s.status === "unknown"));
  close();
  catalog.changed();
  assert.equal(requests.length, 6);
});

test("an inheritance change keeps the settings rows without offering an unconfirmed account's models", async () => {
  const settings = { enabled: true, inheritUserConfig: true };
  let report = { ...ready, settings };
  const catalog = createProgramCatalog({
    identity: () => "host",
    api: async () => ({ programs: [report] })
  });
  const row = () => catalog.list({ forSettings: true })[0];
  await catalog.refresh();
  for (const inheritUserConfig of [false, true]) {
    report = {
      program: "codex",
      status: "unknown",
      refreshing: true,
      settings: { ...settings, inheritUserConfig },
      models: []
    };
    await catalog.save("codex", (before) => ({ ...before, inheritUserConfig }));
    await catalog.refresh();
    assert.equal(row().settings.inheritUserConfig, inheritUserConfig);
    assert.equal(row().models[0].id, "shared");
    assert.equal(row().refreshing, true);
    assert.equal(catalog.list()[0].status, "unknown");
    assert.deepEqual(catalog.current()[0].models, []);
    assert.equal(catalog.current()[0].limits, undefined);
  }
  report = { ...report, status: "not_logged_in", refreshing: false };
  await catalog.refresh();
  assert.equal(row().status, "not_logged_in");
  assert.deepEqual(row().models, []);
  assert.equal(row().limits, undefined);
});

test("program quota resets use the remote clock and stop retrying a stale deadline", async (t) => {
  const start = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start + 2000 });
  const reset = start + 1000;
  const exhaustedLimit = { id: "codex:primary", usedPercent: 100, resetsAt: new Date(reset).toISOString() };
  let reads = 0;
  const catalog = createProgramCatalog({
    identity: () => "remote",
    async api() {
      reads++;
      return {
        serverTime: reads === 1 ? start : reset,
        programs: [{ ...ready, models: [{ ...localModel, exhaustedLimit }] }]
      };
    }
  });
  const close = catalog.watch(() => {});
  t.after(close);
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  await advance(0);
  await advance(1000);
  assert.equal(reads, 1);
  await advance(1000);
  assert.equal(reads, 2);
  await advance(2000);
  await advance(2000);
  assert.equal(reads, 4);
  await advance(60_000);
  assert.equal(reads, 4);
});

test("a late program save and queued edits stay on the computer that supplied the settings", async () => {
  let backend = "A";
  const held = Promise.withResolvers();
  const writes = [];
  const failures = [];
  const response = (plan) => ({
    programs: [
      { ...ready, plan, settings: { enabled: true, inheritUserConfig: true, runPermission: "auto" } }
    ]
  });
  const catalog = createProgramCatalog({
    identity: () => backend,
    showToast: (message) => failures.push(message),
    api(path, options) {
      if (path === "/api/local-programs") return Promise.resolve(response(backend));
      writes.push([backend, options.json]);
      return held.promise;
    }
  });
  await catalog.refresh();
  const save = catalog.save("codex", (settings) => ({ ...settings, runPermission: "full" }));
  await catalog.save("codex", (settings) => ({ ...settings, enabled: false }));
  assert.deepEqual(catalog.current(), []);
  backend = "B";
  await catalog.refresh();
  held.resolve(response("A"));
  await save;
  assert.deepEqual(writes, [["A", { program: "codex", settings: { runPermission: "full" } }]]);
  assert.deepEqual(failures, []);
  assert.equal(catalog.list()[0].plan, "B");
  assert.equal(catalog.list()[0].settings.runPermission, "auto");
  assert.equal(catalog.current()[0].models[0].id, "shared");
});
