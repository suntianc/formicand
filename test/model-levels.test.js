import test from "node:test";
import assert from "node:assert/strict";
import { availableModels } from "../dist/src/kit/model/model-catalog.js";
import { endpointLevels, fitLevel, modelLevels, offeredLevels } from "../dist/src/kit/model/model-levels.js";
import {
  modelsDevModel,
  refreshModelsDev,
  trimModelsDev,
  useModelsDevTable
} from "../dist/src/kit/model/models-dev.js";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFormicandModel } from "../dist/src/kit/model/model-profile.js";
import { parseConnectionProfile, parseReasoningLevels } from "../dist/src/kit/model/connection-profile.js";

/**
 * Each model's reasoning levels (#27): what the provider's `/models` entry
 * says first, then models.dev (the shipped copy; tests never refresh it), then
 * the connection's own choice. Only levels Pi can send survive.
 */

test("a /models entry names its levels in either shape, and Pi's unknown names are ignored", () => {
  // The shape a custom provider returned, trimmed to the reasoning fields.
  const entry = {
    id: "auto/gpt-6.1-terra",
    reasoning: true,
    reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"],
    supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }]
  };
  assert.deepEqual(endpointLevels(entry), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(endpointLevels({ supported_reasoning_levels: [{ effort: "max" }, { effort: "off" }] }), [
    "off",
    "max"
  ]);
  assert.deepEqual(endpointLevels({ reasoning: false }), ["off"]);
  assert.equal(endpointLevels({ reasoning: true }), undefined, "saying it reasons names no levels");
  assert.equal(endpointLevels({ reasoning_levels: ["ultra"] }), undefined);
  assert.equal(endpointLevels(null), undefined);
});

test("levels come from the endpoint, then a narrowed choice, then models.dev, then every level", async () => {
  const endpoint = await modelLevels({
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-v4-pro",
    endpoint: ["low", "high"]
  });
  assert.deepEqual(endpoint, { levels: ["low", "high"], source: "endpoint" });

  useModelsDevTable(table);
  try {
    assert.deepEqual(
      await modelLevels({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-pro" }),
      {
        levels: ["off", "low", "high", "max"],
        source: "catalog"
      }
    );
    // A relay serving a model the catalog knows elsewhere takes its levels, unless narrowed by hand.
    assert.deepEqual(await modelLevels({ baseUrl: "https://relay.example/v1", model: "deepseek-v4-pro" }), {
      levels: ["off", "low", "high", "max"],
      source: "catalog"
    });
    assert.deepEqual(
      await modelLevels({
        baseUrl: "https://relay.example/v1",
        model: "deepseek-v4-pro",
        manual: ["off", "high"]
      }),
      { levels: ["off", "high"], source: "manual" }
    );
  } finally {
    useModelsDevTable(undefined);
  }

  // A model the catalog does not know uses the connection's choice, or every level.
  assert.deepEqual(
    await modelLevels({
      baseUrl: "https://relay.example/v1",
      model: "relay-private-model",
      manual: ["off", "high"]
    }),
    { levels: ["off", "high"], source: "manual" }
  );
  assert.deepEqual((await modelLevels({ baseUrl: "https://relay.example/v1", model: "anything" })).levels, [
    "off",
    "low",
    "medium",
    "high",
    "xhigh",
    "max"
  ]);
});

/** A models.dev `api.json` cut down to the shapes the catalog reads. */
const source = {
  deepseek: {
    api: "https://api.deepseek.com",
    models: {
      "deepseek-v4-pro": {
        name: "DeepSeek V4 Pro",
        reasoning: true,
        reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
        limit: { context: 1048576, output: 393216 },
        modalities: { input: ["text"] }
      }
    }
  },
  "alibaba-cn": {
    api: "https://dashscope.aliyuncs.com/compatible-mode/v1/",
    models: {
      "qwen3.6-27b": {
        reasoning: true,
        reasoning_options: [{ type: "toggle" }, { type: "budget_tokens" }],
        limit: { context: 262144, output: 65536 },
        modalities: { input: ["text", "image"] }
      },
      "qwen-plus": { reasoning: false, limit: { context: 131072, output: 8192 } }
    }
  },
  volcengine: {
    api: "https://ark.cn-beijing.volces.com/api/v3",
    models: {
      "glm-5.3-flash-260828": {
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }]
      }
    }
  },
  zhipuai: {
    api: "https://open.bigmodel.cn/api/paas/v4",
    models: {
      "glm-5.3-flash": {
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }]
      },
      "glm-5.4": { reasoning: true },
      "deepseek-r1": { reasoning: true, reasoning_options: [{ type: "budget_tokens" }] }
    }
  },
  openai: {
    models: {
      "gpt-4o": { reasoning: false, modalities: { input: ["text", "image"] } },
      "gpt-5": {
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high"] }]
      }
    }
  },
  broken: { api: "not an address", models: { x: { reasoning: true } } }
};
const table = trimModelsDev(source);

test("models.dev is trimmed to levels and limits, and looked up by address, then by the same model elsewhere", () => {
  assert.deepEqual(
    table.providers.map((provider) => provider.api),
    [
      "https://api.deepseek.com",
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "https://ark.cn-beijing.volces.com/api/v3",
      "https://open.bigmodel.cn/api/paas/v4",
      "https://api.openai.com/v1"
    ],
    "a provider without an address takes its SDK's; one with no usable address is left out"
  );
  assert.throws(() => trimModelsDev([]), /不是对象/);
  assert.throws(() => trimModelsDev({}), /没有服务商/);
  useModelsDevTable(table);
  try {
    assert.deepEqual(modelsDevModel("https://api.deepseek.com/v1", "deepseek-v4-pro"), {
      reasoning: true,
      levels: ["off", "low", "high", "max"],
      name: "DeepSeek V4 Pro",
      contextWindow: 1048576,
      maxTokens: 393216,
      images: false
    });
    // A switch alone is high; a budget alone names no level; one that does not reason is off.
    assert.deepEqual(
      modelsDevModel("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.6-27b")?.levels,
      ["off", "high"]
    );
    assert.deepEqual(modelsDevModel("https://open.bigmodel.cn/api/paas/v4", "deepseek-r1"), {
      reasoning: true,
      images: false
    });
    assert.deepEqual(modelsDevModel("https://dashscope.aliyuncs.com/compatible-mode/v1", "QWEN-PLUS"), {
      reasoning: false,
      levels: ["off"],
      contextWindow: 131072,
      maxTokens: 8192,
      images: false
    });
    // Saying it reasons without levels leaves the levels open.
    assert.deepEqual(modelsDevModel("https://open.bigmodel.cn/api/paas/v4", "glm-5.4"), {
      reasoning: true,
      images: false
    });
    // Another provider's model: its levels, under an owner prefix or a snapshot suffix, without limits.
    assert.deepEqual(modelsDevModel("https://relay.example/v1", "zai-org/GLM-5.3-Flash"), {
      reasoning: true,
      levels: ["off", "low", "high", "max"]
    });
    assert.deepEqual(modelsDevModel("https://relay.example/v1", "deepseek-v4-pro-0528")?.levels, [
      "off",
      "low",
      "high",
      "max"
    ]);
    assert.equal(modelsDevModel("https://api.openai.com/v1", "gpt-4o")?.images, true);
    // The settings never offer minimal, so the catalog leaves it out.
    assert.deepEqual(modelsDevModel("https://api.openai.com/v1", "gpt-5")?.levels, [
      "off",
      "low",
      "medium",
      "high"
    ]);
    assert.equal(modelsDevModel("https://relay.example/v1", "relay-private-model"), undefined);
  } finally {
    useModelsDevTable(undefined);
  }
  // An older copy wrote a budget-only model as "": it names no levels either.
  useModelsDevTable({
    version: 1,
    providers: [{ api: "https://old.example/v1", models: { r1: ["", 0, 0, 0] } }]
  });
  try {
    assert.deepEqual(modelsDevModel("https://old.example/v1", "r1"), { reasoning: true, images: false });
  } finally {
    useModelsDevTable(undefined);
  }
});

test("models.dev is refreshed into the given file at most once a day", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "formicand-models-dev-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let asked = 0;
  let status = 200;
  const server = createServer((request, response) => {
    asked += 1;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(status === 200 ? source : { error: "down" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = {
    FORMICAND_MODEL_CATALOG_URL: `http://127.0.0.1:${server.address().port}/api.json`
  };
  const cache = join(home, "cache", "models-dev.json");
  useModelsDevTable(
    trimModelsDev({ other: { api: "https://other.example/v1", models: { x: { reasoning: false } } } })
  );
  t.after(() => useModelsDevTable(undefined));

  await refreshModelsDev(cache, env);
  assert.equal(asked, 1);
  assert.deepEqual(JSON.parse(await readFile(cache, "utf8")), table, "the trimmed copy is kept");
  assert.equal(modelsDevModel("https://api.deepseek.com", "deepseek-v4-pro")?.name, "DeepSeek V4 Pro");

  // Within a day the saved copy answers; a day later it is fetched again.
  await refreshModelsDev(cache, env);
  assert.equal(asked, 1);
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(cache, old, old);
  status = 500;
  await assert.rejects(refreshModelsDev(cache, env), /500/);
  assert.equal(asked, 2);
  assert.equal(
    modelsDevModel("https://api.deepseek.com", "deepseek-v4-pro")?.name,
    "DeepSeek V4 Pro",
    "a failed refresh keeps the copy"
  );

  // A saved copy that no longer reads is fetched again; an empty address turns the refresh off.
  status = 200;
  await writeFile(cache, "{");
  await refreshModelsDev(cache, env);
  assert.equal(asked, 3);
  await writeFile(cache, "{");
  await refreshModelsDev(cache, { ...env, FORMICAND_MODEL_CATALOG_URL: "" });
  await refreshModelsDev(cache, { ...env, PI_OFFLINE: "1" });
  assert.equal(asked, 3);
});

test("a process refreshes models.dev only into the file its application names", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "formicand-models-dev-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let asked = 0;
  const server = createServer((request, response) => {
    asked += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(source));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const names = ["FORMICAND_MODEL_CATALOG_CACHE", "FORMICAND_MODEL_CATALOG_URL", "PI_OFFLINE"];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of names)
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    useModelsDevTable(undefined);
  });
  process.env.FORMICAND_MODEL_CATALOG_URL = `http://127.0.0.1:${server.address().port}/api.json`;
  delete process.env.PI_OFFLINE;

  delete process.env.FORMICAND_MODEL_CATALOG_CACHE;
  useModelsDevTable(undefined);
  modelsDevModel("https://api.deepseek.com", "deepseek-v4-pro");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(asked, 0, "without a named file the shipped copy answers and nothing is fetched");

  const cache = join(home, "cache", "models-dev.json");
  process.env.FORMICAND_MODEL_CATALOG_CACHE = cache;
  modelsDevModel("https://api.deepseek.com", "deepseek-v4-pro");
  const deadline = Date.now() + 5000;
  let written;
  while (written === undefined && Date.now() < deadline) {
    written = await readFile(cache, "utf8").catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (written === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(written, "the refresh wrote the named file");
  assert.equal(asked, 1);
  assert.deepEqual(JSON.parse(written), table, "the refresh writes the named file");
});

test("the shipped copy answers for the providers people add", () => {
  for (const [baseUrl, model] of [
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.8-flash"],
    ["https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-2-1-pro-260628"],
    ["https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3.1-Terminus"],
    ["https://tokenhub.tencentmaas.com/v1", "glm-5.3-flash"],
    ["https://api.xiaomimimo.com/v1", "mimo-v2.6-pro"]
  ])
    assert.ok(
      modelsDevModel(baseUrl, model)?.levels?.some((level) => level !== "off"),
      `${model} at ${baseUrl}`
    );
});

test("the catalog carries each model's endpoint levels", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      data: [
        { id: "selected", reasoning_levels: ["low", "high", "ultra"] },
        { id: "plain" },
        { id: "fixed", reasoning: false }
      ]
    })
  );
  assert.deepEqual(
    await availableModels({
      model: "selected",
      baseUrl: "https://relay.example",
      apiKey: "fake-catalog-key"
    }),
    [{ id: "selected", levels: ["low", "high"] }, { id: "plain" }, { id: "fixed", levels: ["off"] }]
  );
});

test("a connection's chosen levels are known, not empty, and include its default", () => {
  assert.deepEqual(parseReasoningLevels(["max", "off", "high", "high"]), ["off", "high", "max"]);
  assert.throws(() => parseReasoningLevels([]), /至少选择一项/);
  assert.throws(() => parseReasoningLevels(["ultra"]), /已知档位/);
  const fallback = {
    api: "openai-responses",
    reasoningEffort: "off",
    supportsReasoningEffort: false,
    supportsPromptCacheKey: false,
    mainMaxTokens: 8192,
    subagentMaxTokens: 8192,
    contextWindow: 256000
  };
  assert.deepEqual(parseConnectionProfile({ reasoningLevels: ["off", "high"] }, fallback).reasoningLevels, [
    "off",
    "high"
  ]);
  assert.throws(
    () => parseConnectionProfile({ reasoningLevels: ["low", "high"] }, fallback),
    /默认的推理强度须是支持的档位之一/
  );
  assert.equal(
    "reasoningLevels" in
      parseConnectionProfile({ reasoningLevels: null }, { ...fallback, reasoningLevels: ["off"] }),
    false,
    "null clears a narrowed choice"
  );
});

test("a level the model lacks becomes the next one up, else the next one down", () => {
  assert.equal(fitLevel("medium", ["off", "low", "high", "max"]), "high");
  assert.equal(fitLevel("xhigh", ["off", "low", "high", "max"]), "max");
  assert.equal(fitLevel("max", ["off", "low", "medium"]), "medium");
  assert.equal(fitLevel("minimal", ["off", "low", "high"]), "low");
  assert.equal(fitLevel("high", ["off"]), "off");
  assert.equal(fitLevel("low", ["off", "low"]), "low");

  useModelsDevTable(table);
  try {
    const deepseek = "https://api.deepseek.com";
    assert.deepEqual(offeredLevels(deepseek, "deepseek-v4-pro", { supportsReasoningEffort: true }), [
      "off",
      "low",
      "high",
      "max"
    ]);
    assert.deepEqual(
      offeredLevels(deepseek, "deepseek-v4-pro", {
        supportsReasoningEffort: true,
        reasoningLevels: ["off", "high"]
      }),
      ["off", "high"]
    );
    assert.deepEqual(offeredLevels(deepseek, "deepseek-v4-pro", { supportsReasoningEffort: false }), ["off"]);
    assert.deepEqual(
      offeredLevels("https://gateway.example/v1", "private", { supportsReasoningEffort: true }),
      ["off", "low", "medium", "high", "xhigh", "max"]
    );
  } finally {
    useModelsDevTable(undefined);
  }
});

test("an automatic thinking format follows Pi's entry, else the address's switch for a model naming levels", () => {
  const compat = (baseUrl, model, extra = {}) =>
    createFormicandModel({
      baseUrl,
      model,
      api: "openai-completions",
      supportsReasoningEffort: true,
      ...extra
    }).compat;
  useModelsDevTable(table);
  try {
    const dashscope = "https://dashscope.aliyuncs.com/compatible-mode/v1";
    // A model that only switches thinking on is sent enable_thinking alone.
    assert.equal(compat(dashscope, "qwen3.6-27b").thinkingFormat, "qwen");
    assert.equal(compat(dashscope, "qwen3.6-27b").supportsReasoningEffort, false);
    // One that does not reason, or always does, is left to Pi.
    assert.equal(compat(dashscope, "qwen-plus").thinkingFormat, undefined);
    assert.equal(compat(dashscope, "deepseek-r1").thinkingFormat, undefined);
    assert.equal(compat(dashscope, "deepseek-r1").supportsReasoningEffort, true);
    // Volcengine switches with DeepSeek's thinking object and keeps the level.
    const ark = compat("https://ark.cn-beijing.volces.com/api/v3", "glm-5.3-flash-260828");
    assert.equal(ark.thinkingFormat, "deepseek");
    assert.equal(ark.supportsReasoningEffort, true);
    // Another protocol or an unknown address are left alone.
    assert.equal(compat(dashscope, "qwen3.6-27b", { api: "openai-responses" }).thinkingFormat, undefined);
    assert.equal(compat("https://gateway.example/v1", "qwen3.6-27b").thinkingFormat, undefined);
    // The switch never sends reasoning_effort where the connection turned it off.
    assert.equal(
      compat("https://ark.cn-beijing.volces.com/api/v3", "glm-5.3-flash-260828", {
        supportsReasoningEffort: false
      }).supportsReasoningEffort,
      false
    );
  } finally {
    useModelsDevTable(undefined);
  }
  // Pi's own table: Kimi's older models switch thinking, its newer ones take a level.
  const kimi = "https://api.moonshot.cn/v1";
  assert.equal(compat(kimi, "kimi-k2.6").thinkingFormat, "deepseek");
  assert.equal(compat(kimi, "kimi-k2.6").supportsReasoningEffort, false);
  assert.equal(compat(kimi, "kimi-k3").thinkingFormat, "openai");
  assert.equal(compat(kimi, "kimi-k3").requiresReasoningContentOnAssistantMessages, true);
  assert.equal(compat("https://api.xiaomimimo.com/v1", "mimo-v2.6-pro").thinkingFormat, "deepseek");
});
