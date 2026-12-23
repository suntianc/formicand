import { assertPrivateFile } from "./fixtures/private-file.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { createWebSearchSettings } from "../dist/src/dashboard/web-search-settings.js";
import { restBook } from "../dist/src/kit/web/service-rest.js";
const require = createRequire(import.meta.url);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-search-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = process.env.FORMICAND_CONFIG;
  const savedHome = process.env.FORMICAND_HOME;
  process.env.FORMICAND_CONFIG = join(root, "config.json");
  process.env.FORMICAND_HOME = join(root, "home");
  const keys = [
    "FORMICAND_WEB_TOOLS",
    "FORMICAND_WEB_SEARCH_SERVICES",
    "FORMICAND_EXA_API_KEY",
    "EXA_API_KEY",
    "FORMICAND_EXA_MCP_ENDPOINT",
    "FORMICAND_TAVILY_API_KEY",
    "FORMICAND_FIRECRAWL_API_KEY",
    "FORMICAND_ANYSEARCH_API_KEY",
    "FORMICAND_KEENABLE_API_KEY",
    "FORMICAND_DEEPSEEK_SEARCH_API_KEY"
  ];
  const env = keys.map((key) => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env.FORMICAND_CONFIG;
    else process.env.FORMICAND_CONFIG = saved;
    if (savedHome === undefined) delete process.env.FORMICAND_HOME;
    else process.env.FORMICAND_HOME = savedHome;
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { root, paths: { configPath: join(root, "config.json") } };
}
test("Web search settings persist choices privately without changing the model connection", async (t) => {
  const { root, paths } = await fixture(t);
  const config = { model: "fixture-model", apiKey: "model-secret" };
  await writeFile(paths.configPath, JSON.stringify(config));
  let active = false;
  const settings = createWebSearchSettings(root, config, () => active);
  assert.equal(settings.status().provider, "exa");
  assert.equal(settings.status().authenticated, false, "no configuration means anonymous Exa");
  await settings.save({ provider: "exa", exaApiKey: "exa-secret" });
  assert.equal(settings.status().authenticated, true);
  assert.doesNotMatch(JSON.stringify(settings.status()), /exa-secret|model-secret/);
  const saved = JSON.parse(await readFile(paths.configPath, "utf8"));
  assert.equal(saved.model, "fixture-model");
  assert.deepEqual(
    saved.webSearch,
    { enabled: true, provider: "exa", services: {} },
    "the first version's page saves the new shape, still readable by the first version"
  );
  await assertPrivateFile(paths.configPath);
  active = true;
  await assert.rejects(settings.save({ provider: "off" }), /停止运行/);
  active = false;
  await settings.save({ provider: "off" });
  assert.equal(settings.status().enabled, false);
  await settings.save({ provider: "exa", clearExaApiKey: true });
  assert.equal(settings.status().authenticated, false);
  process.env.FORMICAND_WEB_TOOLS = "0";
  await assert.rejects(settings.save({ provider: "exa" }), /启动环境/);
});
test("Web search settings create a missing config and reject invalid input", async (t) => {
  const { root } = await fixture(t);
  const settings = createWebSearchSettings(root, {}, () => false);
  await assert.rejects(settings.save({ provider: "bad" }), /搜索服务/);
  await settings.save({ provider: "off" });
  assert.equal(settings.status().provider, "off");
});
test("each service's key is kept in the credential store, cleared alone, and a new key ends a rest", async (t) => {
  const { root, paths } = await fixture(t);
  const config = { model: "fixture-model" };
  await writeFile(paths.configPath, JSON.stringify(config));
  const credentialsPath = join(root, "credentials.json");
  await writeFile(
    credentialsPath,
    JSON.stringify({ version: 1, modelProviders: {}, webSearch: { exaApiKey: "exa-old" } })
  );
  const settings = createWebSearchSettings(root, config, () => false, { credentialsPath });
  assert.equal(settings.status().services[0].hasKey, true, "the first version's stored Exa key still counts");
  const rests = restBook(join(root, "home", "runtime", "web-search-rests.json"));
  rests.record("tavily", { reason: "quota", until: Date.now() + 3_600_000 });
  rests.record("anysearch", { reason: "quota", until: Date.now() + 3_600_000 });
  assert.equal(settings.status().services[3].resting.reason, "quota");
  await settings.save({
    services: {
      tavily: { apiKey: "tv-secret" },
      keenable: { apiKey: "keen-secret" },
      deepseek: { enabled: true, apiKey: "ds-secret" }
    }
  });
  const stored = JSON.parse(await readFile(credentialsPath, "utf8"));
  assert.deepEqual(stored.webSearch, {
    exaApiKey: "exa-old",
    tavilyApiKey: "tv-secret",
    keenableApiKey: "keen-secret",
    deepseekApiKey: "ds-secret"
  });
  const saved = await readFile(paths.configPath, "utf8");
  assert.doesNotMatch(saved, /secret|exa-old/);
  assert.deepEqual(JSON.parse(saved).webSearch.services, { deepseek: { enabled: true } });
  const status = settings.status();
  assert.deepEqual(
    status.services.filter((service) => service.active).map((service) => service.id),
    ["exa", "tavily", "firecrawl", "anysearch", "keenable", "deepseek"]
  );
  assert.equal(status.services[1].resting, undefined, "a new key gets a fresh try");
  assert.equal(status.services[3].resting.reason, "quota", "an untouched service keeps resting");
  assert.doesNotMatch(JSON.stringify(status), /secret|exa-old/);
  await settings.save({ services: { tavily: { clearApiKey: true } } });
  assert.deepEqual(JSON.parse(await readFile(credentialsPath, "utf8")).webSearch, {
    exaApiKey: "exa-old",
    keenableApiKey: "keen-secret",
    deepseekApiKey: "ds-secret"
  });
  assert.equal(settings.status().services[1].hasKey, false);
  await assertPrivateFile(credentialsPath);
});
