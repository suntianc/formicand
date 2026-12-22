import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProjectFileIndex } from "../dist/src/workspace/project-file-index.js";
import { projectOverview } from "../dist/src/workspace/project-overview.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { profileId, providerConfig } from "./model-provider-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

test("the project overview follows indexed references but never exports manifests or reads outside links", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-polish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "repo");
  const file = async (path, body = "") => {
    await mkdir(join(project, path, ".."), { recursive: true });
    await writeFile(join(project, path), body);
  };
  await file(
    "package.json",
    JSON.stringify({
      dependencies: { vue: "PRIVATE_VERSION", "private-package": "*" },
      scripts: { start: "execute private script" }
    })
  );
  await file("tsconfig.json");
  await file("docs/setup.md");
  await file("src/gui/windows-helper/Cargo.toml", "PRIVATE_MANIFEST");
  await file("src/gui/windows-helper/src/main.rs", "PRIVATE_SOURCE");
  await file("tools/api/requirements.txt", "fastapi>=0.1\n# Flask\nhttps://private.example/");
  await file("tools/api/main.py");
  await file("vendor/ignored.ts");
  await file(".hidden/secrets");
  await file("node_modules/other/package.json");
  await file("dist/index.js");
  await file("tools/fake/index.js");
  await writeFile(join(root, "outside.json"), JSON.stringify({ dependencies: { react: "*" } }));
  if (process.platform !== "win32")
    await symlink(join(root, "outside.json"), join(project, "tools/fake/package.json"));
  const index = createProjectFileIndex();
  const overview = (references) => projectOverview(index, project, references);
  const base = await overview([]);
  assert.deepEqual(base.stack.sort(), ["Node.js", "TypeScript", "Vue"]);
  assert.ok(base.structure.includes("src"));
  assert.ok(base.structure.includes("src/gui"));
  assert.ok(base.structure.includes("docs"));
  assert.doesNotMatch(JSON.stringify(base), /vendor|hidden|node_modules|dist|PRIVATE|private/);
  const nested = await overview([
    "src/gui/windows-helper/src/main.rs",
    "tools/fake/index.js",
    "tools/api/missing.py"
  ]);
  assert.ok(nested.stack.includes("Rust"));
  assert.doesNotMatch(JSON.stringify(nested), /PRIVATE|React|Python/);
  const python = await overview(["tools/api/main.py"]);
  assert.ok(python.stack.includes("Python"));
  assert.ok(python.stack.includes("FastAPI"));
  assert.doesNotMatch(JSON.stringify(python), /PRIVATE|private|Rust|Flask/);
  assert.deepEqual((await overview([])).stack.sort(), base.stack);
  assert.equal(await projectOverview(index, join(root, "gone"), []), undefined);
});

test("draft requests follow the live summary setting, fall back to the selected model and keep errors private", async (t) => {
  const main = await modelProtocolFixture("openai-completions", (body) => {
    if (JSON.stringify(body).includes("force-error"))
      return { status: 400, error: { message: "PRIVATE_SERVICE_ERROR" } };
    return { text: "会话模型润色结果" };
  });
  const utility = await modelProtocolFixture("openai-completions", (_body, calls) =>
    calls.length === 1 ? { text: "辅助模型润色结果" } : { status: 400, error: { message: "unavailable" } }
  );
  const entry = { id: "helper", baseUrl: utility.baseUrl, model: "helper", apiKey: "fake-key" };
  const session = { id: "selected", baseUrl: main.baseUrl, model: "browser-fixture", apiKey: "fake-main" };
  const dashboard = await startDashboard({
    defaultProject: false,
    config: providerConfig([entry, session])
  });
  t.after(async () => {
    await dashboard.stop();
    await Promise.all([main.close(), utility.close()]);
  });
  const post = (data, path = "/api/composer/polish") =>
    fixtureFetch(dashboard.base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    });
  const configure = async (id) => {
    const response = await post({ profileId: id }, "/api/model-settings/utility");
    assert.equal(response.status, 200, await response.text());
  };
  const url = dashboard.base + "/api/composer/polish";
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  assert.equal((await fixtureFetch(url)).status, 405);
  for (const input of [
    { draft: " " },
    { draft: "a", attachments: ["/etc/test"] },
    { draft: "a", files: [123] },
    { draft: "a", previousTurn: [] },
    { draft: "a", previousTurn: { assistant: "x".repeat(4097) } }
  ])
    assert.equal((await post(input)).status, 400);
  assert.equal(main.requests.length + utility.requests.length, 0);
  const draft = "帮我看看 @src/app.ts " + "很长的需求".repeat(1000);
  const data = {
    draft,
    files: ["src/app.ts", "ignored.ts"],
    attachments: ["notes.md"],
    profileId: profileId(session),
    model: session.model,
    projectDirectory: "/PRIVATE_PATH",
    previousTurn: { user: "问题", assistant: "回复", activity: "PRIVATE_ACTIVITY" },
    systemPrompt: "PRIVATE_OVERRIDE",
    preview: "PRIVATE_PREVIEW"
  };
  assert.deepEqual(await (await post(data)).json(), { text: "会话模型润色结果" });
  assert.equal(main.requests.length, 1);
  assert.equal(utility.requests.length, 0);
  await configure(profileId(entry));
  assert.deepEqual(await (await post(data)).json(), { text: "辅助模型润色结果" });
  const { body } = utility.requests[0];
  assert.equal(body.model, "helper");
  assert.equal(body.messages.length, 2);
  const prompt = await readFile(
    new URL("../.pi/prompts/formicand-prompt-polish.md", import.meta.url),
    "utf8"
  );
  assert.equal(body.messages[0].content, prompt.trim());
  const content = body.messages[1].content;
  assert.deepEqual(JSON.parse(typeof content === "string" ? content : content[0].text), {
    draft,
    context: {
      previousTurn: { user: "问题", assistant: "回复" },
      files: ["src/app.ts"],
      attachments: ["notes.md"]
    }
  });
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE/);
  assert.deepEqual(await (await post(data)).json(), { text: "会话模型润色结果" });
  assert.equal(utility.requests.length, 2);
  assert.equal(main.requests.length, 2);
  await configure("");
  const error = await post({ draft: "force-error", profileId: profileId(session) });
  assert.ok(error.status >= 500);
  assert.doesNotMatch(await error.text(), /PRIVATE|force-error/);
  assert.equal(utility.requests.length, 2);
  assert.equal(main.requests.length, 3);
  assert.equal(main.requests[0].body.model, "browser-fixture");
});
