import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFormicandModel } from "../dist/src/kit/model/model-profile.js";
import { createModelStreams } from "../dist/src/kit/model/model-provider.js";
import { trimModelsDev, useModelsDevTable } from "../dist/src/kit/model/models-dev.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

const exec = promisify(execFile);

/**
 * How each service is asked for reasoning. The model is declared at the
 * service's own address, which decides the format, and its request goes to a
 * local fixture that records the body.
 */
async function sentBody(fixture, baseUrl, model, reasoning) {
  const declared = createFormicandModel({
    baseUrl,
    model,
    api: "openai-completions",
    supportsReasoningEffort: true
  });
  const local = createFormicandModel({ baseUrl: fixture.baseUrl, model, supportsReasoningEffort: true });
  const stream = createModelStreams("openai-completions").streamSimple(
    { ...declared, baseUrl: local.baseUrl },
    { messages: [{ role: "user", content: "Confirm", timestamp: Date.now() }] },
    // Pi is given no level at off, as every Formicand request does.
    { apiKey: "local-fixture", ...(reasoning === "off" ? {} : { reasoning }) }
  );
  await stream.result();
  return fixture.requests.at(-1).body;
}

test("each service is asked for reasoning its own way, and off sends no level", async (t) => {
  const fixture = await modelProtocolFixture("openai-completions", () => ({ text: "ok" }));
  t.after(() => fixture.close());
  useModelsDevTable(
    trimModelsDev({
      "alibaba-cn": {
        api: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        models: { "qwen3.6-plus": { reasoning: true, reasoning_options: [{ type: "toggle" }] } }
      },
      volcengine: {
        api: "https://ark.cn-beijing.volces.com/api/v3",
        models: {
          "doubao-seed-2-1-pro": {
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }]
          }
        }
      }
    })
  );
  t.after(() => useModelsDevTable(undefined));
  const dashscope = "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const ark = "https://ark.cn-beijing.volces.com/api/v3";
  const kimi = "https://api.moonshot.cn/v1";
  for (const [baseUrl, model, reasoning, fields] of [
    // Alibaba switches thinking with enable_thinking; a model that only switches takes no level.
    [dashscope, "qwen3.6-plus", "high", { enable_thinking: true, reasoning_effort: undefined }],
    [dashscope, "qwen3.6-plus", "off", { enable_thinking: false, reasoning_effort: undefined }],
    // Volcengine takes DeepSeek's thinking object with the level.
    [ark, "doubao-seed-2-1-pro", "high", { thinking: { type: "enabled" }, reasoning_effort: "high" }],
    [ark, "doubao-seed-2-1-pro", "off", { thinking: undefined, reasoning_effort: undefined }],
    // Pi's own table: Kimi's older models switch thinking, its newer ones take a level.
    [kimi, "kimi-k2.6", "high", { thinking: { type: "enabled" }, reasoning_effort: undefined }],
    [kimi, "kimi-k3", "high", { thinking: undefined, reasoning_effort: "high" }],
    // An address nothing describes is sent reasoning_effort.
    [
      "https://gateway.example/v1",
      "private",
      "max",
      { thinking: undefined, enable_thinking: undefined, reasoning_effort: "max" }
    ]
  ]) {
    const body = await sentBody(fixture, baseUrl, model, reasoning);
    for (const [field, value] of Object.entries(fields))
      assert.deepEqual(body[field], value, `${model} ${reasoning} ${field}`);
  }
});

test("the real Main launcher sends the connection's reasoning effort", { timeout: 45000 }, async (t) => {
  const fixture = await modelProtocolFixture("openai-completions", () => ({ text: "Effort confirmed." }));
  t.after(() => fixture.close());
  const root = await mkdtemp(join(tmpdir(), "formicand-thinking-main-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await mkdir(project);
  const configPath = join(root, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      baseUrl: fixture.baseUrl,
      apiKey: "local-fixture",
      model: "glm-fixture",
      reasoningEffort: "max",
      supportsReasoningEffort: true
    })
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(FORMICAND_|PI_|FORMICAND_)/.test(name))
  );
  const pending = exec(
    process.execPath,
    ["scripts/start-pi.mjs", "--print", "--mode", "json", "Confirm the fixture"],
    {
      cwd: resolve("."),
      timeout: 35000,
      maxBuffer: 4000000,
      env: {
        ...env,
        FORMICAND_CONFIG: configPath,
        FORMICAND_PROJECT_DIR: project,
        FORMICAND_WORKSPACE: join(root, "workspace"),
        FORMICAND_AGENT_LAUNCH: "1",
        FORMICAND_TASK_ID: "format-task",
        FORMICAND_RUN_ID: "format-run",
        PI_CODING_AGENT_DIR: join(root, "pi"),
        FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
        FORMICAND_DISABLE_SESSION_TITLES: "1",
        PI_OFFLINE: "1"
      }
    }
  );
  pending.child.stdin.end();
  const { stdout, stderr } = await pending;
  assert.ok(stdout.includes("Effort confirmed."), stderr);
  assert.equal(fixture.requests[0].body.thinking, undefined);
  assert.equal(fixture.requests[0].body.reasoning_effort, "max");
});
