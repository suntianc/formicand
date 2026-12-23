import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import {
  changedKeyServices,
  configuredWebTools,
  deepseekModelKey,
  publicWebSearchStatus,
  sameWebTools,
  saveWebSearchConfig,
  webToolSecrets
} from "../dist/src/runtime/web-search-config.js";

const HOME = { FORMICAND_HOME: "/nonexistent-formicand-home" };
const ids = (web) => web?.services.map((service) => service.id);

test("a fresh configuration turns on the five services that need no key", () => {
  const web = configuredWebTools({}, HOME);
  assert.deepEqual(ids(web), ["exa", "tavily", "firecrawl", "anysearch", "keenable"]);
  assert.ok(web.services.every((service) => service.apiKey === undefined));
  assert.equal(web.restFile, join("/nonexistent-formicand-home", "runtime", "web-search-rests.json"));
  assert.equal(web.localRead, undefined);
  assert.equal(configuredWebTools({}, { ...HOME, FORMICAND_WEB_TOOLS: "0" }), undefined);
  assert.equal(configuredWebTools({}, { ...HOME, FORMICAND_WEB_LOCAL_READ: "0" }).localRead, false);
  assert.throws(() => configuredWebTools({}, { FORMICAND_WEB_TOOLS: "off" }), /0 or 1/);
  assert.throws(() => configuredWebTools({}, { FORMICAND_WEB_LOCAL_READ: "no" }), /0 or 1/);
});

test("the first version's settings keep meaning what they meant", () => {
  assert.equal(
    configuredWebTools({ webSearch: { provider: "off" } }, { ...HOME, FORMICAND_WEB_TOOLS: "1" }),
    undefined
  );
  assert.deepEqual(ids(configuredWebTools({ webSearch: { provider: "exa" } }, HOME)), [
    "exa",
    "tavily",
    "firecrawl",
    "anysearch",
    "keenable"
  ]);
  const keyed = configuredWebTools({ webSearch: { provider: "exa", exaApiKey: "exa-secret" } }, HOME);
  assert.equal(keyed.services[0].apiKey, "exa-secret");
  assert.throws(() => configuredWebTools({ webSearch: { provider: "invalid" } }, {}), /provider/);
  // Saving rewrites it in the new shape.
  const saved = saveWebSearchConfig({ webSearch: { provider: "off", exaApiKey: "exa-secret" } }, {});
  assert.deepEqual(saved.webSearch, {
    exaApiKey: "exa-secret",
    enabled: false,
    provider: "off",
    services: {}
  });
});

test("DeepSeek joins only with a key, its own or the model connection's", () => {
  const on = { deepseek: { enabled: true } };
  assert.deepEqual(ids(configuredWebTools({ webSearch: { services: on } }, HOME)), [
    "exa",
    "tavily",
    "firecrawl",
    "anysearch",
    "keenable"
  ]);
  const own = configuredWebTools({ webSearch: { services: on, deepseekApiKey: "ds-search" } }, HOME);
  assert.equal(own.services.at(-1).apiKey, "ds-search");
  const model = {
    modelProviders: {
      activeId: "x",
      providers: [
        { id: "other", baseUrl: "https://api.example.org/v1", apiKey: "other-key", models: [] },
        { id: "ds", baseUrl: "https://api.deepseek.com", apiKey: "ds-model", models: [] }
      ]
    }
  };
  assert.equal(deepseekModelKey(model), "ds-model");
  assert.equal(deepseekModelKey({ baseUrl: "https://api.deepseek.com/v1", apiKey: "single" }), "single");
  assert.equal(deepseekModelKey({ baseUrl: "https://api.example.org", apiKey: "single" }), undefined);
  const reused = configuredWebTools(
    { ...model, webSearch: { services: { deepseek: { enabled: true, reuseModelKey: true } } } },
    HOME
  );
  assert.equal(reused.services.at(-1).apiKey, "ds-model");
  const off = configuredWebTools(
    { ...model, webSearch: { services: { deepseek: { enabled: true } } } },
    HOME
  );
  assert.equal(ids(off).includes("deepseek"), false, "reusing the model key is off by default");
});

test("environment settings choose services, keys and test endpoints", () => {
  const web = configuredWebTools(
    { webSearch: { tavilyApiKey: "saved" } },
    {
      ...HOME,
      FORMICAND_WEB_SEARCH_SERVICES: "tavily, keenable, deepseek",
      FORMICAND_TAVILY_API_KEY: "from-env",
      FORMICAND_KEENABLE_API_KEY: "keen-env",
      FORMICAND_KEENABLE_ENDPOINT: "http://127.0.0.1:9/keenable",
      FORMICAND_DEEPSEEK_SEARCH_API_KEY: "ds-env",
      FORMICAND_TAVILY_ENDPOINT: "http://127.0.0.1:9/tavily"
    }
  );
  assert.deepEqual(web.services, [
    { id: "tavily", apiKey: "from-env", endpoint: "http://127.0.0.1:9/tavily" },
    { id: "keenable", apiKey: "keen-env", endpoint: "http://127.0.0.1:9/keenable" },
    { id: "deepseek", apiKey: "ds-env" }
  ]);
  assert.deepEqual(webToolSecrets(web), ["from-env", "keen-env", "ds-env"]);
  assert.throws(
    () => configuredWebTools({}, { FORMICAND_WEB_SEARCH_SERVICES: "bing" }),
    /unknown service: bing/
  );
  assert.equal(
    configuredWebTools(
      { webSearch: { services: { exa: { enabled: false } } } },
      { ...HOME, FORMICAND_WEB_SEARCH_SERVICES: "" }
    ),
    undefined
  );
  assert.ok(sameWebTools(configuredWebTools({}, HOME), configuredWebTools({}, HOME)));
  assert.ok(
    !sameWebTools(
      configuredWebTools({}, HOME),
      configuredWebTools({ webSearch: { tavilyApiKey: "k" } }, HOME)
    )
  );
});

test("status names every service and never a key", () => {
  const status = publicWebSearchStatus(
    {
      webSearch: { tavilyApiKey: "tv-secret", services: { firecrawl: { enabled: false } } },
      baseUrl: "https://api.deepseek.com",
      apiKey: "model-secret"
    },
    HOME
  );
  assert.equal(status.enabled, true);
  assert.equal(status.managedByEnvironment, false);
  assert.deepEqual(
    status.services.map((service) => [service.id, service.enabled, service.hasKey, service.active]),
    [
      ["exa", true, false, true],
      ["tavily", true, true, true],
      ["firecrawl", false, false, false],
      ["anysearch", true, false, true],
      ["keenable", true, false, true],
      ["deepseek", false, false, false]
    ]
  );
  const deepseek = status.services.at(-1);
  assert.equal(deepseek.modelKeyAvailable, true);
  assert.equal(deepseek.reuseModelKey, false);
  assert.match(deepseek.keyUrl, /^https:\/\/platform\.deepseek\.com\//);
  assert.doesNotMatch(JSON.stringify(status), /tv-secret|model-secret/);
  assert.equal(
    publicWebSearchStatus({}, { ...HOME, FORMICAND_TAVILY_API_KEY: "x" }).managedByEnvironment,
    true
  );
  // A blank key, in the environment or saved by hand, is no key: the page says what search uses.
  const blank = publicWebSearchStatus(
    { webSearch: { exaApiKey: "  ", deepseekApiKey: "" } },
    { ...HOME, FORMICAND_TAVILY_API_KEY: " ", FORMICAND_DEEPSEEK_SEARCH_API_KEY: "" }
  );
  assert.deepEqual(
    blank.services.map((service) => [service.id, service.hasKey]),
    [
      ["exa", false],
      ["tavily", false],
      ["firecrawl", false],
      ["anysearch", false],
      ["keenable", false],
      ["deepseek", false]
    ]
  );
  assert.equal(configuredWebTools({ webSearch: { exaApiKey: "  " } }, HOME).services[0].apiKey, undefined);
});

test("a save changes only what it names and validates every field", () => {
  const config = { webSearch: { enabled: true, tavilyApiKey: "old", services: { exa: { enabled: false } } } };
  const next = saveWebSearchConfig(config, {
    services: {
      tavily: { apiKey: " new-key " },
      deepseek: { enabled: true, reuseModelKey: true },
      firecrawl: { enabled: false }
    }
  });
  assert.deepEqual(next.webSearch, {
    enabled: true,
    provider: "exa",
    tavilyApiKey: "new-key",
    services: {
      exa: { enabled: false },
      deepseek: { enabled: true, reuseModelKey: true },
      firecrawl: { enabled: false }
    }
  });
  assert.equal(
    saveWebSearchConfig(next, { services: { tavily: { clearApiKey: true } } }).webSearch.tavilyApiKey,
    undefined
  );
  // Versions before the service list read only `provider`, and stop at a file without it.
  assert.equal(saveWebSearchConfig(next, { enabled: false }).webSearch.enabled, false);
  assert.equal(saveWebSearchConfig(next, { enabled: false }).webSearch.provider, "off");
  // A later version's service is kept and left alone.
  const later = { webSearch: { services: { bing: { enabled: true } } } };
  assert.deepEqual(ids(configuredWebTools(later, HOME)), [
    "exa",
    "tavily",
    "firecrawl",
    "anysearch",
    "keenable"
  ]);
  assert.deepEqual(saveWebSearchConfig(later, { enabled: true }).webSearch.services, {
    bing: { enabled: true }
  });
  assert.deepEqual(changedKeyServices({ provider: "exa", exaApiKey: "" }), []);
  assert.deepEqual(changedKeyServices({ services: { tavily: { apiKey: "k" }, exa: { enabled: false } } }), [
    "tavily"
  ]);
  // The first version's page sends this shape.
  const legacy = saveWebSearchConfig(config, { provider: "exa", exaApiKey: "exa-key" });
  assert.equal(legacy.webSearch.exaApiKey, "exa-key");
  assert.equal(saveWebSearchConfig(legacy, { provider: "off" }).webSearch.enabled, false);
  assert.equal(
    saveWebSearchConfig(legacy, { provider: "exa", clearExaApiKey: true }).webSearch.exaApiKey,
    undefined
  );
  assert.throws(() => saveWebSearchConfig(config, { services: { bing: {} } }), /没有这个搜索服务/);
  assert.throws(() => saveWebSearchConfig(config, { services: { tavily: { apiKey: "bad\nkey" } } }), /单行/);
  assert.throws(
    () => saveWebSearchConfig(config, { services: { tavily: { reuseModelKey: true } } }),
    /只有 DeepSeek/
  );
  assert.throws(() => saveWebSearchConfig(config, { enabled: "yes" }), /布尔值/);
  assert.throws(() => saveWebSearchConfig(config, { provider: "unknown" }), /Exa 或关闭/);
});
