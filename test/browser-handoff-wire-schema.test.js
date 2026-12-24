import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { normalizeContext, validateToolArguments } from "@earendil-works/pi-ai";
import { z } from "zod";
import { createFormicandModel } from "../dist/src/kit/model/model-profile.js";
import { createModelStreams } from "../dist/src/kit/model/model-provider.js";
import { handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";
import { handoffCommand } from "../dist/src/kit/browser/windows-browser-handoff.js";
import { handoffSchema } from "../dist/src/kit/browser/handoff-schema.js";
import { handoffDescription } from "../dist/src/kit/browser/browser-observation.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { registerComputer } from "../dist/agent/brain/computer.js";

async function registrations(t, platform, expected) {
  const native = platform === "mac" ? "darwin" : "win32";
  if (process.platform !== native) return [expected];
  // The personal Agent's local Unix socket must fit sun_path even inside the test runner.
  const root = await mkdtemp(platform === "mac" ? "/tmp/fa-" : join(tmpdir(), "fa-"));
  const handlers = [],
    tools = [];
  let lifecycle;
  t.after(async () => {
    await lifecycle?.dispose();
    for (const handler of handlers) await handler();
    await rm(root, { recursive: true, force: true });
  });
  const pi = {
    on: (event, handler) => {
      if (event === "session_shutdown") handlers.push(handler);
    },
    registerTool: (tool) => {
      if (tool.name === "browser_handoff") tools.push(tool);
    }
  };
  const context = {
    taskWorkspace: root,
    workspaceRoot: root,
    projectDirectory: root,
    taskId: "task-fixture",
    supportsImages: false
  };
  const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const jiti = requirePi("jiti").createJiti(import.meta.url);
  if (platform === "mac") {
    const { registerBrowserTools } = await jiti.import(resolve(".pi/runtime/tools/browser-use.ts"));
    lifecycle = registerBrowserTools(pi, context);
  } else {
    const { registerBrowserHandoff } = await jiti.import(resolve(".pi/runtime/tools/browser-handoff.ts"));
    registerBrowserHandoff(pi, context);
  }
  registerComputer(pi, root, root);
  assert.equal(tools.length, 2);
  // Only the first application has cua_script to point to.
  for (const [index, tool] of tools.entries()) {
    assert.deepEqual(tool.parameters, expected.parameters);
    assert.equal(
      tool.description,
      handoffDescription({ windows: platform === "windows", scripts: index === 0 })
    );
    const result = await tool.execute(
      "invalid",
      { operation: "click", pageId: crypto.randomUUID(), elementId: "unusable", text: "wrong" },
      undefined,
      undefined,
      { cwd: root, model: { input: ["text"] } }
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.dispatchStatus, "not_sent");
  }
  return tools;
}

for (const [platform, source] of Object.entries({ mac: handoffInput, windows: handoffCommand })) {
  test(platform + " keeps handoff operations and boundaries across provider changes", async (t) => {
    const branches = z.toJSONSchema(source).oneOf;
    const tool = {
      name: "browser_handoff",
      parameters: handoffSchema(source)
    };
    const operations = branches.map((b) => b.properties.operation.const);
    assert.equal(new Set(operations).size, 20);
    assert.equal(operations.includes("release"), platform === "mac");
    assert.equal(operations.includes("wait_for_handoff"), platform === "windows");
    const fields = new Set(branches.flatMap((b) => Object.keys(b.properties)));
    for (const registered of await registrations(t, platform, tool))
      for (const api of ["anthropic-messages", "openai-responses", "openai-completions"]) {
        // Capture the actual request. The fixture's 400 for Messages is deliberate.
        const fixture = await modelProtocolFixture(api);
        t.after(() => fixture.close());
        const model = createFormicandModel({
          api,
          model: "fixture",
          baseUrl: fixture.baseUrl,
          supportsReasoningEffort: false
        });
        const stream = createModelStreams(api).streamSimple(
          model,
          normalizeContext({
            messages: [{ role: "user", content: "List the tabs", timestamp: Date.now() }],
            tools: [registered]
          }),
          { apiKey: "local-fixture", maxRetries: 0, signal: AbortSignal.timeout(5000) }
        );
        const result = await stream.result();
        assert.equal(fixture.requests.length, 1, result.errorMessage);
        const entry = fixture.requests[0].body.tools[0];
        const wire = entry.function ?? entry;
        assert.notEqual(wire.strict, true);
        const schema = wire.input_schema ?? wire.parameters;
        assert.equal(schema.type, "object");
        assert.deepEqual(new Set(Object.keys(schema.properties)), fields, api);
        assert.deepEqual(schema.required, ["operation"]);
        assert.equal(schema.additionalProperties, false);
        assert.deepEqual(schema.properties.operation.enum, operations);
        assert.ok(schema.properties.query.properties.read.enum.includes("regionList"));
        assert.ok(schema.properties.query.properties.read.enum.includes("region"));
        assert.equal(schema.properties.query.properties.keyColumn.maxLength, 256);
        assert.deepEqual(registered.parameters, tool.parameters);
        assert.doesNotMatch(JSON.stringify(schema), /~standard|"\$ref"/);
        assert.equal(schema.properties.elementId.maxLength, platform === "mac" ? 180 : 80);
        assert.equal(schema.properties.text.minLength ?? 0, 0);
        assert.equal(schema.properties.text.maxLength, 65536);
        assert.equal(schema.properties.url.maxLength, 8192);
        if (platform === "windows") assert.equal(schema.properties.value.maxLength, 4000);
        assert.match(schema.properties.operation.description, /click.*elementId/);
        // OpenAI checks the root of every function before it starts generation.
        for (const keyword of ["oneOf", "anyOf", "allOf", "enum", "const", "not"])
          assert.ok(!Object.hasOwn(schema, keyword), `${api}: forbidden root ${keyword}`);
        assert.deepEqual(
          registered.parameters.anyOf,
          branches.map((b) => ({ properties: { operation: b.properties.operation }, required: b.required }))
        );
      }
    const pageId = crypto.randomUUID(),
      elementId = crypto.randomUUID() + "/7";
    const click = { operation: "click", pageId, elementId };
    const validate = (args) =>
      validateToolArguments(tool, { type: "toolCall", id: "test", name: tool.name, arguments: args });
    for (const args of [
      click,
      { operation: "dialog", pageId, accept: true, text: "" },
      { operation: "paste", pageId, text: "x".repeat(65536) }
    ])
      assert.deepEqual(source.parse(validate(args)), args);
    for (const args of [
      { operation: "click", pageId },
      { operation: "fill", elementId, pageId },
      { operation: "type", pageId },
      { operation: "drag", pageId },
      { operation: "wrong" }
    ])
      assert.throws(() => validate(args));
    for (const args of [
      { ...click, text: "extra" },
      { ...click, desiredChecked: true, expectDownload: true },
      { operation: "paste", pageId, text: "" },
      { operation: "dialog", pageId, accept: true, text: "x".repeat(4097) }
    ])
      assert.throws(() => source.parse(validate(args)));
  });
}
