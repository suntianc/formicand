import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

test(
  "real Main Pi discovers the semantic handoff tool, lists its own receiver and releases it on shutdown",
  { skip: process.platform !== "win32", timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-pi-handoff-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace"),
      project = join(root, "project"),
      local = join(root, "LocalAppData");
    await Promise.all([workspace, project, local].map((path) => mkdir(path)));
    const provider = await modelProtocolFixture("openai-completions", (_body, requests) => {
      if (requests.length === 1) return { name: "enable_tools", arguments: { groups: ["computer"] } };
      if (requests.length === 2) return { name: "browser_handoff", arguments: { operation: "list" } };
      return { text: "HANDOFF_LISTED" };
    });
    t.after(() => provider.close());
    const config = join(root, "config.json");
    await writeFile(
      config,
      JSON.stringify({
        baseUrl: provider.baseUrl,
        apiKey: "fixture",
        model: "fixture",
        supportsImages: false,
        reasoningEffort: "off",
        supportsReasoningEffort: false
      })
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("FORMICAND_") && !key.startsWith("PI_"))
    );
    const pending = promisify(execFile)(
      process.execPath,
      ["scripts/start-pi.mjs", "--print", "--mode", "json", "List the browser tabs handed to this task."],
      {
        cwd: resolve("."),
        timeout: 48000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...env,
          LOCALAPPDATA: local,
          FORMICAND_HOME: join(root, "home"),
          FORMICAND_CONFIG: config,
          FORMICAND_PROJECT_DIR: project,
          FORMICAND_WORKSPACE: workspace,
          FORMICAND_AGENT_LAUNCH: "1",
          FORMICAND_TASK_ID: "fixture-tabs",
          FORMICAND_RUN_ID: "fixture-run",
          PI_CODING_AGENT_DIR: join(root, "pi"),
          PI_OFFLINE: "1",
          FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
          FORMICAND_DISABLE_SESSION_TITLES: "1"
        }
      }
    );
    pending.child.stdin.end();
    const { stdout } = await pending;
    assert.match(stdout, /HANDOFF_LISTED/);
    assert.ok(
      provider.requests[1].body.tools.some((tool) => tool.function?.name === "browser_handoff"),
      "computer exposes the browser tool to the model"
    );
    const final = provider.requests.at(-1).body.messages.findLast((message) => message.role === "tool");
    const value = JSON.parse(withoutMainState(final.content));
    assert.deepEqual(value.pages, [], JSON.stringify(value));
    assert.equal(value.status, "no_extension_contact");
    assert.equal(value.extensionConnected, false);
    assert.match(value.receiver, /xture-tabs/);
    assert.deepEqual(await readdir(join(local, "Formicand", "BrowserHandoff", "sessions")), []);
  }
);
