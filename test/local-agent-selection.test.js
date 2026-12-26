import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { localProfileId, parseLocalSelection } from "../dist/src/local-agents/selection.js";
import { parseLocalPrograms, programSettings } from "../dist/src/local-agents/settings.js";
import { createMainCapacityLedger } from "../dist/src/runtime/main-capacity.js";
import { readFormicandConfig } from "../dist/src/runtime/config.js";
import {
  builtinAgentSettings,
  parseBuiltinAgentSettings,
  publicModelRoles,
  resolveDelegatedModelRole,
  resolveModelRole,
  saveRoleSettings
} from "../dist/src/runtime/role-models.js";
import { parseAgentDefinition, serializeAgentDefinition } from "../dist/src/runtime/agent-definitions.js";
import { deleteProvider, selectedConnection, modelConnections } from "../dist/src/runtime/model-providers.js";
import { resolveUtilityModel, saveUtilityModel } from "../dist/src/runtime/utility-model.js";
import { delegatedEnv } from "../dist/src/dashboard/subagent-backend.js";
import { createModelSettings } from "../dist/src/dashboard/model-settings.js";
import { providerConfig } from "./model-provider-fixture.mjs";

const api = providerConfig([
  { id: "codex", baseUrl: "https://example.invalid/v1", model: "model", apiKey: "only-for-api" }
]);
const profileId = "local:codex#model";
const definition = { name: "helper", description: "检查代码", permission: "read", prompt: "" };
const local = { profileId, runPermission: "full" };

test("a local choice cannot become an API connection, even with a same-name provider and an environment key", () => {
  const config = saveRoleSettings(api, { role: "executor", settings: local });
  const delegation = { role: "executor" };
  const result = resolveDelegatedModelRole(config, delegation, { FORMICAND_API_KEY: "never" });
  assert.deepEqual(result, {
    kind: "local",
    role: "executor",
    source: "host",
    program: "codex",
    model: "model",
    profileId,
    runPermission: "full"
  });
  const display = publicModelRoles(config).roles.find((entry) => entry.role === "executor");
  assert.deepEqual(display.effective, result);
  assert.throws(
    () =>
      delegatedEnv({ config, delegation, role: "executor", resolveMainModel: () => assert.fail("fallback") }),
    /Codex/
  );
  assert.throws(() => selectedConnection(config, { profileId }), /API/);
  assert.throws(() => selectedConnection(config, { profile: profileId }), /API/);
  const after = deleteProvider(config, { id: "codex" });
  assert.deepEqual(after.roleModels.host.executor, local);
  assert.deepEqual(resolveDelegatedModelRole(after, delegation), result);
});

test("main, router and utility reject local profiles explicitly, including one-off model and saved values", () => {
  for (const [role, label] of [
    ["main", /主对话只能用 API/],
    ["router", /路由模型只能用 API/]
  ]) {
    assert.throws(() => saveRoleSettings(api, { role, settings: { profileId } }), label);
    assert.throws(() => resolveModelRole(api, { role, profileId }, {}), label);
    assert.throws(() => resolveModelRole(api, { role, model: profileId }, {}), label);
    const config = { ...api, roleModels: { version: 1, host: { [role]: { profileId } } } };
    assert.throws(
      () => resolveModelRole(config, { role }, { FORMICAND_API_BASE: "https://example.invalid" }),
      label
    );
  }
  assert.throws(() => saveUtilityModel(api, { profileId }), /辅助模型只能用 API/);
  assert.throws(() => resolveUtilityModel({ utilityModel: { profileId } }), /辅助模型只能用 API/);
});

test("an Agent's Markdown preserves local profile and runPermission and old definitions stay sparse", () => {
  const old = serializeAgentDefinition(definition);
  assert.equal(old.includes("runPermission"), false);
  assert.deepEqual(parseAgentDefinition(old).definition, definition);
  const saved = { ...definition, profile: "local:claude#sonnet[1m]", runPermission: "auto" };
  const text = serializeAgentDefinition(saved);
  assert.deepEqual(parseAgentDefinition(text).definition, saved);
  assert.match(parseAgentDefinition(text.replace("auto", "ask")).error, /运行权限/);
  assert.match(parseAgentDefinition(text.replace("claude#", "unknown#")).error, /本机/);
});

test("local selections round trip program-specific ids without changing API profiles", () => {
  for (const [program, model] of [
    ["claude", "sonnet[1m]"],
    ["codex", "gpt-5.4-mini"],
    ["antigravity", "org/model_name:latest"]
  ]) {
    const id = localProfileId(program, model);
    assert.equal(id, "local:" + program + "#" + model);
    assert.deepEqual(parseLocalSelection(id), { program, model });
  }
  for (const id of [undefined, "", "codex#model", "local#model"])
    assert.equal(parseLocalSelection(id), undefined);
});

test("malformed local selections never become API ids or CLI flags", () => {
  for (const program of ["constructor", "toString", "__proto__", "agy", "", "Codex", "unknown"]) {
    assert.throws(() => localProfileId(program, "model"), /本机程序/);
    assert.throws(() => parseLocalSelection("local:" + program + "#model"), /本机程序/);
  }
  for (const model of [
    "",
    "one#two",
    "--help",
    "a;b",
    "a b",
    "../m",
    "a//b",
    "m\n",
    "a".repeat(161),
    "local:codex"
  ]) {
    assert.throws(() => localProfileId("codex", model), /编号/);
    assert.throws(() => parseLocalSelection("local:codex#" + model), /编号/);
  }
  for (const id of ["local:", "local:claude", "local:codex#x#y"]) {
    assert.throws(() => resolveDelegatedModelRole(api, { role: "reviewer", profileId: id }), /本机/);
    assert.throws(() => saveRoleSettings(api, { role: "executor", settings: { profileId: id } }), /本机/);
  }
});

test("each built-in project field inherits independently and a custom Agent uses its own permission", () => {
  const projectDirectory = join(tmpdir(), "project");
  const config = saveRoleSettings(
    {
      ...api,
      localPrograms: { codex: { runPermission: "auto", modelEfforts: { model: "high" } } }
    },
    { role: "reviewer", settings: local }
  );
  const resolve = (data, extra = {}) =>
    resolveDelegatedModelRole(data, { role: "reviewer", projectDirectory, ...extra });
  const project = saveRoleSettings(config, {
    role: "reviewer",
    projectDirectory,
    settings: { prompt: "project" }
  });
  assert.equal(resolve(project).source, "host");
  assert.equal(resolve(project).thinkingLevel, "high");
  assert.equal(resolve(project).runPermission, "full");
  assert.equal(resolve(project, { customAgent: true, profileId }).runPermission, "auto");
  assert.equal(
    resolve(project, { customAgent: true, profileId, runPermission: "full" }).runPermission,
    "full"
  );
  assert.equal(resolve(project, { profileId: "codex#model" }).connectionId, "codex");
  assert.deepEqual(parseBuiltinAgentSettings(builtinAgentSettings(project, "reviewer", projectDirectory)), {
    ...builtinAgentSettings(config, "reviewer"),
    prompt: "project",
    runPermission: "full"
  });
  const other = saveRoleSettings(project, {
    role: "reviewer",
    projectDirectory,
    settings: { runPermission: "auto", thinkingLevel: "low" }
  });
  assert.equal(resolve(other).runPermission, "auto");
  assert.equal(resolve(other).profileId, profileId);
  assert.equal(resolve(other).thinkingLevel, "low");
  assert.equal(resolve(other, { thinkingLevel: "max" }).thinkingLevel, "max");
  const changed = saveRoleSettings(other, {
    role: "reviewer",
    projectDirectory,
    settings: { profileId: "local:claude#opus" }
  });
  assert.equal(resolve(changed).source, "project");
  assert.equal(resolve(changed).runPermission, "full");
  assert.equal(resolve(deleteProvider(changed, { id: "codex" })).program, "claude");
  assert.equal(
    resolve(saveRoleSettings(changed, { role: "reviewer", projectDirectory, settings: {} })).program,
    "codex"
  );
  assert.throws(() => resolve(project, { model: "other" }), /不一致/);
  assert.throws(
    () => parseBuiltinAgentSettings({ ...builtinAgentSettings(project, "reviewer"), runPermission: "ask" }),
    /运行权限/
  );
  assert.throws(
    () => saveRoleSettings(config, { role: "reviewer", settings: { runPermission: true } }),
    /运行权限/
  );
});

test("disabled local programs surface a role error even with a usable API fallback", () => {
  const config = saveRoleSettings(
    { ...api, localPrograms: { codex: { enabled: false } } },
    { role: "executor", settings: local }
  );
  assert.throws(
    () =>
      resolveDelegatedModelRole(
        config,
        { role: "executor" },
        { FORMICAND_API_BASE: "https://example.invalid" }
      ),
    /Codex 已停用/
  );
  const role = publicModelRoles(config).roles.find((entry) => entry.role === "executor");
  assert.equal(role.effective, null);
  assert.match(role.error, /Codex 已停用/);
});

test("local program defaults are read-only and configuration is strict per program", () => {
  const defaults = {
    enabled: true,
    inheritUserConfig: true,
    runPermission: "auto",
    modelEfforts: {},
    hiddenModels: []
  };
  assert.deepEqual(programSettings(undefined, "claude"), { ...defaults, formicandEntrypoint: false });
  assert.deepEqual(programSettings({}, "codex"), defaults);
  assert.deepEqual(programSettings({ antigravity: { enabled: false } }, "antigravity"), {
    ...defaults,
    enabled: false
  });
  for (const invalid of [
    { other: {} },
    { codex: { formicandEntrypoint: false } },
    { antigravity: { formicandEntrypoint: true } },
    { claude: { runPermission: "ask" } },
    { claude: { formicandEntrypoint: 1 } },
    { codex: { enabled: "yes" } },
    { codex: { hiddenModels: ["#"] } },
    { codex: { modelEfforts: { model: "custom" } } },
    { claude: { modelEfforts: { "--danger": "high" } } },
    { codex: { inheritUserConfig: null } },
    { claude: { executablePath: "relative" } },
    { codex: { executablePath: join(tmpdir(), "sh") } },
    { claude: { executablePath: join(tmpdir(), "a\nb", "claude") } },
    { codex: { loginCommand: "evil" } }
  ])
    assert.throws(() => parseLocalPrograms(invalid), /本机程序|可执行文件/);
});

async function configFile(t, initial) {
  const root = await mkdtemp(join(tmpdir(), "local-models-"));
  const path = join(root, "config.json");
  const previous = process.env.FORMICAND_CONFIG;
  process.env.FORMICAND_CONFIG = path;
  t.after(async () => {
    if (previous === undefined) delete process.env.FORMICAND_CONFIG;
    else process.env.FORMICAND_CONFIG = previous;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path, JSON.stringify(initial));
  const reopen = () => readFormicandConfig(root, { FORMICAND_CONFIG: path });
  return { root, path, reopen, read: async () => JSON.parse(await readFile(path, "utf8")) };
}

test("opening and saving legacy configuration never materializes program or permission defaults", async (t) => {
  const legacy = {
    workspaceRoot: "keep",
    roleModels: { version: 1, host: { executor: { prompt: "before" } } }
  };
  const { root, read, reopen } = await configFile(t, legacy);
  const config = reopen();
  const settings = createModelSettings(root, config, { credentialsPath: join(root, "credentials.json") });
  assert.equal("localPrograms" in config, false);
  assert.equal("runPermission" in builtinAgentSettings(config, "executor"), false);
  assert.deepEqual(await read(), legacy);
  await settings.saveRole({ role: "executor", settings: { prompt: "after" } });
  assert.deepEqual(await read(), {
    ...legacy,
    roleModels: { version: 1, host: { executor: { prompt: "after" } } }
  });
  const claude = {
    hiddenModels: ["sonnet[1m]"],
    modelEfforts: { opus: "max" },
    runPermission: "full",
    inheritUserConfig: false,
    formicandEntrypoint: true,
    executablePath: join(root, "bin", "claude")
  };
  await Promise.all([
    settings.saveLocalProgram("claude", claude),
    settings.saveLocalProgram("codex", { enabled: false })
  ]);
  assert.deepEqual(reopen().localPrograms, { claude, codex: { enabled: false } });
  await assert.rejects(settings.saveLocalProgram("codex", { formicandEntrypoint: true }), /本机程序/);
  await settings.saveLocalProgram("claude", {});
  assert.deepEqual((await read()).localPrograms, { codex: { enabled: false } });
  await settings.saveLocalProgram("codex", {});
  assert.equal("localPrograms" in (await read()), false);
  assert.equal("localPrograms" in config, false);
});

test("invalid saved role, utility or local settings are rejected on reload", async (t) => {
  const { path, reopen } = await configFile(t, {});
  for (const [input, reason] of [
    [{ localPrograms: { codex: { runPermission: "unlimited" } } }, /本机程序/],
    [{ roleModels: { version: 1, host: { main: { profileId } } } }, /主对话只能/],
    [{ roleModels: { version: 1, host: { router: { profileId } } } }, /路由模型只能/],
    [{ roleModels: { version: 1, projects: { [tmpdir()]: { main: { profileId } } } } }, /主对话只能/],
    [{ roleModels: { version: 1, host: { reviewer: { runPermission: "ask" } } } }, /运行权限/],
    [{ model: profileId }, /主对话只能/],
    [{ utilityModel: { profileId } }, /辅助模型只能/]
  ]) {
    await writeFile(path, JSON.stringify(input));
    assert.throws(reopen, reason);
  }
});

test("external Main refuses local models before writing a queued demand or claiming a slot", async () => {
  const ledger = createMainCapacityLedger({
    host: "fixture",
    settings: () => ({ resident: 1, continuation: 0 }),
    store: { update: () => assert.fail("queue was touched") }
  });
  const request = {
    projectId: "project",
    sessionId: "session",
    taskId: "task",
    runId: "run",
    kind: "regular",
    prompt: "hello"
  };
  await assert.rejects(ledger.enqueue({ ...request, submission: { profileId } }), /主对话只能/);
  await assert.rejects(ledger.admit({ ...request, model: profileId }), /主对话只能/);
});

test("legacy API model names such as local:latest still survive saving, restart, resolution and Agent Markdown", async (t) => {
  const { root, read, reopen } = await configFile(t, {});
  const config = reopen();
  const settings = createModelSettings(root, config, { credentialsPath: join(root, "credentials.json") });
  const { providers } = await settings.saveProvider({
    name: "Fixture",
    baseUrl: "https://example.invalid/v1",
    apiKey: "fixture-key"
  });
  const providerId = providers[0].id;
  const model = "local:latest";
  await settings.saveModels({ providerId, models: [{ id: model }] });
  assert.equal((await read()).model, model);
  assert.equal(reopen().model, model);
  assert.equal(resolveModelRole(config, { role: "main", model }, {}).model, model);
  const owned = { ...definition, profile: providerId + "#" + model, model };
  assert.deepEqual(parseAgentDefinition(serializeAgentDefinition(owned)).definition, owned);
  const delegated = resolveDelegatedModelRole(config, { role: "executor", profileId: owned.profile });
  assert.equal(delegated.connectionId, providerId);
  assert.equal(delegated.model, model);
  await settings.saveLocalProgram("claude", { enabled: false });
  assert.equal(reopen().model, model);
});

test("a padded API profile still owns its connection and prevents deletion", () => {
  const config = providerConfig([
    { id: "first", baseUrl: "https://example.invalid/v1", model: "unused" },
    { id: "second", baseUrl: "https://example.invalid/v1", model: "chosen" }
  ]);
  config.roleModels = { version: 1, host: { main: { profileId: " second#chosen " } } };
  assert.equal(modelConnections(config).activeId, "second#chosen");
  assert.throws(() => deleteProvider(config, { id: "second" }), /正被使用/);
});
