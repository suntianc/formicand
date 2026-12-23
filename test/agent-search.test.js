import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentSearchStatus, brainSearch, saveAgentSearch, searchRestFile } from "../dist/agent/search.js";
import { openSecretStore } from "../dist/agent/secrets.js";
import { restBook } from "../dist/src/kit/web/service-rest.js";

const OPENAI = { baseUrl: "https://api.openai.com/v1", model: "gpt", api: "openai-completions" };
const DEEPSEEK = { baseUrl: "https://api.deepseek.com", model: "deepseek-chat", api: "openai-completions" };

async function queen(t) {
  const home = await mkdtemp(join(tmpdir(), "formicand-agent-search-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = await openSecretStore(home, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
  return { home, store };
}

const ids = (search) => search?.services.map((service) => service.id);

test("Queen searches with the five services that need no key until the owner chooses", async (t) => {
  const { home, store } = await queen(t);
  const status = await agentSearchStatus(home, store, OPENAI, "sk-model", {});
  assert.equal(status.enabled, true);
  assert.equal(status.managedByEnvironment, false);
  assert.deepEqual(
    status.services.filter((service) => service.active).map((service) => service.id),
    ["exa", "tavily", "firecrawl", "anysearch", "keenable"]
  );
  const deepseek = status.services.find((service) => service.id === "deepseek");
  assert.deepEqual(
    { enabled: deepseek.enabled, active: deepseek.active, modelKeyAvailable: deepseek.modelKeyAvailable },
    { enabled: false, active: false, modelKeyAvailable: false }
  );
  const search = await brainSearch(home, store, OPENAI, "sk-model", {});
  assert.deepEqual(ids(search), ["exa", "tavily", "firecrawl", "anysearch", "keenable"]);
  assert.equal(search.restFile, searchRestFile(home));
});

test("keys go to the secret store, never the settings file, and a cleared one is gone", async (t) => {
  const { home, store } = await queen(t);
  await saveAgentSearch(
    home,
    store,
    { services: { tavily: { apiKey: " tv-secret " }, firecrawl: { enabled: false } } },
    {}
  );
  assert.equal(await store.get("search-tavily-key"), "tv-secret");
  const file = await readFile(join(home, "search.json"), "utf8");
  assert.doesNotMatch(file, /tv-secret/);
  assert.deepEqual(JSON.parse(file).services, { firecrawl: { enabled: false } });
  const status = await agentSearchStatus(home, store, OPENAI, "sk-model", {});
  assert.doesNotMatch(JSON.stringify(status), /tv-secret|sk-model/);
  assert.equal(status.services.find((service) => service.id === "tavily").hasKey, true);
  const search = await brainSearch(home, store, OPENAI, "sk-model", {});
  assert.deepEqual(ids(search), ["exa", "tavily", "anysearch", "keenable"]);
  assert.equal(search.services.find((service) => service.id === "tavily").apiKey, "tv-secret");
  // A blank key keeps the saved one.
  await saveAgentSearch(home, store, { services: { tavily: { apiKey: "" } } }, {});
  assert.equal(await store.get("search-tavily-key"), "tv-secret");
  await saveAgentSearch(home, store, { services: { tavily: { clearApiKey: true } } }, {});
  assert.equal(await store.get("search-tavily-key"), undefined);
  await saveAgentSearch(home, store, { enabled: false }, {});
  assert.equal(await brainSearch(home, store, OPENAI, "sk-model", {}), null);
  assert.equal((await agentSearchStatus(home, store, OPENAI, "sk-model", {})).enabled, false);
});

test("DeepSeek borrows the model's key only when the model is DeepSeek's and the owner says so", async (t) => {
  const { home, store } = await queen(t);
  await saveAgentSearch(home, store, { services: { deepseek: { enabled: true, reuseModelKey: true } } }, {});
  const borrowed = await brainSearch(home, store, DEEPSEEK, "sk-deepseek", {});
  assert.equal(borrowed.services.at(-1).id, "deepseek");
  assert.equal(borrowed.services.at(-1).apiKey, "sk-deepseek");
  const status = await agentSearchStatus(home, store, DEEPSEEK, "sk-deepseek", {});
  assert.deepEqual(
    (({ reuseModelKey, modelKeyAvailable, active }) => ({ reuseModelKey, modelKeyAvailable, active }))(
      status.services.find((service) => service.id === "deepseek")
    ),
    { reuseModelKey: true, modelKeyAvailable: true, active: true }
  );
  // Another model's key never reaches DeepSeek.
  assert.equal(ids(await brainSearch(home, store, OPENAI, "sk-other", {})).includes("deepseek"), false);
  // Its own key wins over the model's.
  await saveAgentSearch(home, store, { services: { deepseek: { apiKey: "ds-search" } } }, {});
  assert.equal(
    (await brainSearch(home, store, DEEPSEEK, "sk-deepseek", {})).services.at(-1).apiKey,
    "ds-search"
  );
});

test("a save is checked, a new key ends a rest, and the environment can take the choice over", async (t) => {
  const { home, store } = await queen(t);
  await assert.rejects(saveAgentSearch(home, store, { services: { bing: {} } }, {}), /没有这个搜索服务/);
  await assert.rejects(
    saveAgentSearch(home, store, { services: { tavily: { reuseModelKey: true } } }, {}),
    /只有 DeepSeek/
  );
  await assert.rejects(saveAgentSearch(home, store, { enabled: "yes" }, {}), /布尔值/);
  restBook(searchRestFile(home)).record("tavily", { reason: "quota", until: Date.now() + 60_000 });
  assert.equal(
    (await agentSearchStatus(home, store, OPENAI, "k", {})).services.find(
      (service) => service.id === "tavily"
    ).resting.reason,
    "quota"
  );
  await saveAgentSearch(home, store, { services: { tavily: { apiKey: "tv-new" } } }, {});
  assert.equal(
    (await agentSearchStatus(home, store, OPENAI, "k", {})).services.find(
      (service) => service.id === "tavily"
    ).resting,
    undefined
  );
  const env = {
    FORMICAND_AGENT_WEB_SEARCH_SERVICES: "exa",
    FORMICAND_AGENT_EXA_MCP_ENDPOINT: "http://127.0.0.1:9/mcp"
  };
  assert.equal((await agentSearchStatus(home, store, OPENAI, "k", env)).managedByEnvironment, true);
  assert.deepEqual((await brainSearch(home, store, OPENAI, "k", env)).services, [
    { id: "exa", endpoint: "http://127.0.0.1:9/mcp" }
  ]);
  await assert.rejects(saveAgentSearch(home, store, { enabled: false }, env), /启动环境/);
});

test("a later version's service is left alone, and a damaged file names itself", async (t) => {
  const { home, store } = await queen(t);
  await writeFile(join(home, "search.json"), JSON.stringify({ services: { bing: { enabled: true } } }));
  assert.deepEqual(ids(await brainSearch(home, store, OPENAI, "k", {})), [
    "exa",
    "tavily",
    "firecrawl",
    "anysearch",
    "keenable"
  ]);
  await saveAgentSearch(home, store, { services: { exa: { enabled: false } } }, {});
  assert.deepEqual(JSON.parse(await readFile(join(home, "search.json"), "utf8")).services, {
    bing: { enabled: true },
    exa: { enabled: false }
  });
  await writeFile(join(home, "search.json"), "{");
  await assert.rejects(agentSearchStatus(home, store, OPENAI, "k", {}), /搜索设置文件损坏：.*search\.json/);
});

test("saves from two devices at once both land, and a status reads each key once", async (t) => {
  const { home, store } = await queen(t);
  await Promise.all([
    saveAgentSearch(home, store, { services: { tavily: { enabled: false } } }, {}),
    saveAgentSearch(home, store, { services: { firecrawl: { apiKey: "fc-key" } } }, {}),
    saveAgentSearch(home, store, { services: { anysearch: { enabled: false } } }, {})
  ]);
  assert.deepEqual(JSON.parse(await readFile(join(home, "search.json"), "utf8")).services, {
    tavily: { enabled: false },
    anysearch: { enabled: false }
  });
  assert.equal(await store.get("search-firecrawl-key"), "fc-key");
  assert.deepEqual(await readdir(home).then((names) => names.filter((name) => name.endsWith(".tmp"))), []);
  // A save that fails is its own caller's error; the one queued after it still runs.
  t.mock.method(store, "set", () => Promise.reject(new Error("钥匙串拒绝写入")), { times: 1 });
  const failed = saveAgentSearch(home, store, { services: { tavily: { apiKey: "tv-key" } } }, {});
  const next = saveAgentSearch(home, store, { services: { exa: { enabled: false } } }, {});
  await assert.rejects(failed, /钥匙串拒绝写入/);
  await next;
  assert.equal(JSON.parse(await readFile(join(home, "search.json"), "utf8")).services.exa.enabled, false);
  const get = t.mock.method(store, "get");
  const status = await agentSearchStatus(home, store, OPENAI, "k", {});
  assert.equal(get.mock.callCount(), status.services.length);
});
