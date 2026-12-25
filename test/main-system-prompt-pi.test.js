import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startDashboard } from "./dashboard-fixture.mjs";
import { startLocalProvider } from "./fixtures/pi-process-fixture.mjs";
import { mainWorkingDirectory, withoutMainState } from "./fixtures/main-state.mjs";

/**
 * The system prompt a real Main sends: Formicand's own prompt first, then the
 * sections ordered from what changes least to what changes most, written once
 * per context window so the provider's cached prefix survives.
 */

const MODEL = "system-prompt-model";
const TASK_ID = "system-prompt-task";
const ORDER = [
  "user_main_instructions",
  "current_workspace",
  "custom_agents",
  "web_search",
  "skills",
  "mcp_servers",
  "memory"
];

async function api(dashboard, path, body) {
  const response = await fixtureFetch(`${dashboard.base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  assert.ok(response.ok, `${path} ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function turn(dashboard, prompt) {
  await api(dashboard, `/api/tasks/${TASK_ID}/run`, { prompt });
  for (let waited = 0; waited < 900; waited++) {
    await delay(100);
    const detail = await api(dashboard, `/api/tasks/${TASK_ID}`);
    if (!detail.runtime.active && detail.task.status !== "running") return;
  }
  throw new Error("the turn did not settle");
}

/** A Main whose model answers each tool-carrying request from `script`; a summary request gets a summary. */
async function mainWith(t, script, delegate) {
  let step = 0;
  const provider = await startLocalProvider({
    model: MODEL,
    handle: (body) => {
      if (!body.tools?.length) return { text: "Window summary." };
      if (delegate && body.messages[0]?.content.includes("<subagent_role>")) return delegate(body);
      const reply = script[step++];
      return typeof reply === "function" ? reply(body) : (reply ?? { text: "DONE" });
    }
  });
  t.after(() => provider.close());
  const dashboard = await startDashboard({
    modelEndpoint: provider.baseUrl.replace(/\/v1$/, ""),
    model: MODEL,
    defaultProject: false
  });
  t.after(() => dashboard.stop());
  await writeFile(join(dashboard.root, "config.json"), JSON.stringify({ api: "openai-completions" }));
  await mkdir(join(dashboard.root, "pi"), { recursive: true });
  await writeFile(
    join(dashboard.root, "pi", "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } })
  );
  const projectDirectory = join(dashboard.root, "project");
  await mkdir(projectDirectory, { recursive: true });
  await writeFile(join(projectDirectory, "AGENTS.md"), "PROJECT_RULE: keep it small.\n");
  const { project } = await api(dashboard, "/api/projects", { projectName: "P", projectDirectory });
  await api(dashboard, "/api/tasks", { taskId: TASK_ID, goal: "prompt", projectId: project.projectId });
  const requests = () => provider.requests.filter((request) => request.tools?.length);
  return { dashboard, requests, projectDirectory, projectId: project.projectId };
}

test(
  "a returning delegated edit belongs to the selected draft at dispatch, even after a switch",
  { timeout: 100000 },
  async (t) => {
    const release = Promise.withResolvers();
    let writes = 0;
    const script = [];
    const { dashboard, requests, projectDirectory } = await mainWith(t, script, async () => {
      await release.promise;
      if (!writes++)
        return {
          name: "write",
          arguments: { path: join(projectDirectory, "must-not-exist.txt"), content: "original" }
        };
      if (writes === 2) return { name: "write", arguments: { path: "same.txt", content: "agent A" } };
      return { text: "A settled" };
    });
    t.after(() => release.resolve());
    const git = async (...args) => promisify(execFile)("git", args, { cwd: projectDirectory });
    await git("init", "-b", "main");
    await git("add", ".");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");
    const task = "/api/tasks/" + TASK_ID;
    const selected = () =>
      api(dashboard, task + "/developments", { action: "context_handoff", directoryOnly: true });
    const tool = (name, args) => ({ name, arguments: args });
    let first, second;
    script.push(
      tool("load_skill", { name: "requirement-delivery", mode: "preview" }),
      tool("project_preview", { action: "direct", title: "first" }),
      async () => {
        first = await selected();
        return tool("call_subagent", {
          role: "executor",
          developmentId: "  ",
          task: "Write agent A to same.txt inside this draft."
        });
      },
      tool("project_preview", { action: "direct", draftId: "new", title: "second" }),
      tool("write", { path: "same.txt", content: "B" }),
      () => tool("write", { path: join(first.directory, "forbidden.txt"), content: "inactive write" }),
      () =>
        tool("bash", { command: 'echo inactive > "' + join(first.directory, "forbidden-shell.txt") + '"' }),
      tool("enable_tools", { groups: ["jobs"] }),
      () => tool("start_job", { cwd: first.directory, command: "echo inactive > forbidden-job.txt" }),
      async () => {
        second = await selected();
        release.resolve();
        return tool("wait_for_subagents", {});
      },
      { text: "Done." }
    );
    await turn(dashboard, "Check routing across two drafts.");
    const attempts = async () => {
      for (let i = 0; i < 150; i++) {
        if (
          requests().some(
            (r) =>
              JSON.stringify(r.messages).includes("A settled") &&
              r.tools.some((t) => t.function.name === "call_subagent")
          )
        )
          return;
        await delay(100);
      }
    };
    await attempts();
    assert.ok(first?.draftId && second?.draftId);
    assert.notEqual(first.draftId, second.draftId);
    assert.equal((await selected()).draftId, second.draftId);
    await assert.rejects(readFile(join(projectDirectory, "must-not-exist.txt")), { code: "ENOENT" });
    assert.equal(await readFile(join(first.directory, "same.txt"), "utf8"), "agent A");
    for (const name of ["forbidden.txt", "forbidden-shell.txt", "forbidden-job.txt"])
      await assert.rejects(readFile(join(first.directory, name)), { code: "ENOENT" });
    assert.ok(requests().some((req) => JSON.stringify(req.messages).includes("请先切换到要修改的草稿")));
    assert.equal(await readFile(join(second.directory, "same.txt"), "utf8"), "B");
    await assert.rejects(readFile(join(projectDirectory, "same.txt")), { code: "ENOENT" });
    const callback = requests()
      .flatMap((r) => r.messages)
      .find((m) => JSON.stringify(m.content).includes("A settled") && m.role !== "assistant");
    assert.ok(callback);
    assert.ok(JSON.stringify(callback.content).includes(first.draftId));
  }
);

test(
  "Returning to a draft restores that draft's user sources and notes after a restart",
  { timeout: 100000 },
  async (t) => {
    const script = [];
    const { dashboard, requests, projectDirectory } = await mainWith(t, script);
    const git = async (...args) => promisify(execFile)("git", args, { cwd: projectDirectory });
    await git("init", "-b", "main");
    await git("add", ".");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "base");
    const tool = (name, args) => ({ name, arguments: args });
    const load = tool("load_skill", { name: "requirement-delivery", mode: "preview" });
    const select = (draftId) => tool("project_preview", { action: "direct", draftId });
    const note = (text) => tool("session_notes", { action: "append", text });
    const write = (content) => tool("write", { path: "same.txt", content });
    const ask = async (prompt, ...steps) => {
      script.push(...steps, { text: "OK" });
      await turn(dashboard, prompt);
      return requests().at(-1);
    };
    const selected = () =>
      api(dashboard, "/api/tasks/" + TASK_ID + "/developments", {
        action: "context_handoff",
        directoryOnly: true
      });
    const alpha = await ask("Alpha must retain columns", load, select("new"), write("A"), note("ALPHA-115"));
    const a = await selected();
    const bravo = await ask("Bravo reverses columns", load, select("new"), write("B"), note("BRAVO-228"));
    const b = await selected();
    await dashboard.restart();
    const restored = await ask("Return to Alpha", load, select(a.draftId));
    const initial = requests()[0];
    const prefix = Buffer.from(system(initial));
    assert.notEqual(a.directory, b.directory);
    for (const [i, request] of requests().entries()) {
      assert.ok(prefix.equals(Buffer.from(system(request))), "system bytes changed on request " + (i + 1));
      assert.doesNotMatch(JSON.stringify(request.messages.slice(0, -1)), /Current working directory:/);
      assert.ok(mainWorkingDirectory(request), "missing directory on request " + (i + 1));
    }
    assert.deepEqual([initial, alpha, bravo, restored].map(mainWorkingDirectory), [
      projectDirectory,
      a.directory,
      b.directory,
      a.directory
    ]);
    const last = JSON.stringify(restored.messages.at(-1));
    assert.match(last, /Alpha must retain columns/);
    assert.match(last, /ALPHA-115/);
    assert.doesNotMatch(last, /BRAVO-228/);
    assert.equal((await selected()).directory, a.directory);
    assert.equal(await readFile(join(b.directory, "same.txt"), "utf8"), "B");
    assert.equal(await readFile(join(a.directory, "same.txt"), "utf8"), "A");
  }
);

const system = (request) => request.messages[0].content;
const sectionTags = (text) => [...text.matchAll(/^<([a-z_]+)>$/gm)].map((match) => match[1]);

test(
  "Maestro preserves a draft through discussion and commit, registers once and hands off the same work",
  { timeout: 180_000 },
  async (t) => {
    const script = [];
    const { dashboard, requests, projectDirectory, projectId } = await mainWith(t, script);
    const git = async (cwd, ...args) => (await promisify(execFile)("git", args, { cwd })).stdout.trim();
    await git(projectDirectory, "init", "-b", "main");
    await git(projectDirectory, "config", "user.name", "Fixture");
    await git(projectDirectory, "config", "user.email", "fixture@example.test");
    await git(projectDirectory, "add", ".");
    await git(projectDirectory, "commit", "-m", "base");
    const base = await git(projectDirectory, "rev-parse", "HEAD");
    const ledger = () =>
      api(dashboard, `/api/projects/${projectId}/ledger`, { action: "query" }).then((r) => r.requirements);
    const records = (action, args) =>
      api(dashboard, `/api/tasks/${TASK_ID}/developments`, { action, ...args });
    const initial = await ledger();
    const tool = (name, args) => ({ name, arguments: args });
    const load = (mode) => tool("load_skill", { name: "requirement-delivery", mode });
    const read = tool("project_read", { action: "lookup", request: "搜索" });
    const ask = async (prompt, ...steps) => {
      script.push(...steps, { text: "DONE" });
      await turn(dashboard, prompt);
      assert.equal(requests().length, script.length, prompt);
      return requests().at(-1);
    };
    const sessionNote = (action, text) => tool("session_notes", { action, scope: "session", text });
    await ask(
      "这个搜索框为什么丢焦点？仅分析",
      load("read"),
      read,
      tool("session_notes", { action: "append", text: "BEFORE-DRAFT-517" })
    );
    const previewStart = requests().length;
    const preview = await ask(
      "调小圆角看看",
      load("preview"),
      tool("project_preview", { action: "direct" }),
      tool("write", { path: "radius.txt", content: "8" }),
      tool("project_preview", { action: "preview_direct", checks: [{ name: "radius", exitCode: 0 }] })
    );
    assert.doesNotMatch(JSON.stringify(preview.messages), /diff --git/);
    const { directory } = await records("context_handoff", { directoryOnly: true });
    assert.ok(directory && directory !== projectDirectory, JSON.stringify(preview.messages.at(-1)));
    assert.equal(await readFile(join(directory, "radius.txt"), "utf8"), "8");
    const shared = await ask(
      "再小一点",
      load("preview"),
      tool("project_preview", { action: "direct" }),
      tool("write", { path: "radius.txt", content: "6" }),
      tool("session_notes", { action: "rewrite", text: "DRAFT-ONLY-482" }),
      sessionNote("append", "SESSION-ADDITION-254"),
      sessionNote("read")
    );
    const sharedText = JSON.stringify(shared.messages.at(-1));
    // The first load_skill discovers preview. From then on compare the whole
    // provider declaration, including schemas and ordering, across both turns.
    const inDraft = requests().slice(previewStart + 1);
    assert.ok(inDraft.every((r) => r.tools.some((entry) => entry.function.name === "project_preview")));
    const hashes = inDraft.map((r) => createHash("sha256").update(JSON.stringify(r.tools)).digest("hex"));
    assert.equal(new Set(hashes).size, 1, hashes.join("\n"));
    assert.match(sharedText, /BEFORE-DRAFT-517/);
    assert.match(sharedText, /SESSION-ADDITION-254/);
    assert.doesNotMatch(sharedText, /DRAFT-ONLY-482/);
    assert.equal(await readFile(join(directory, "radius.txt"), "utf8"), "6");
    const paused = await ask("先停一下，只解释");
    assert.deepEqual(paused.tools, preview.tools, "discussing the draft keeps its tools");
    assert.ok(
      !paused.tools.some((entry) => ["project_development", "project_create"].includes(entry.function.name))
    );
    await ask("提交吧", tool("bash", { command: "git add radius.txt && git commit -m rounded" }));
    const commit = await git(directory, "rev-parse", "HEAD");
    assert.notEqual(commit, base);
    assert.equal(await git(projectDirectory, "rev-parse", "HEAD"), base);
    assert.deepEqual(await ledger(), initial);
    assert.deepEqual((await records("query")).developments, []);

    const register = async (title) =>
      ask(
        "只登记功能，不要开发",
        load("read"),
        read,
        tool("enable_tools", { groups: ["project_create"] }),
        tool("project_create", { title, description: "搜索框和搜索结果", aliases: ["查询框"] })
      );
    const registered = await register("搜索");
    assert.ok(
      !registered.tools.some((entry) => entry.function.name === "project_create"),
      JSON.stringify(registered.messages.at(-1))
    );
    const feature = (await ledger()).find((item) => item.title === "搜索");
    assert.ok(feature, JSON.stringify(registered.messages.at(-1)));
    await register("搜索");
    await register("查询框");
    assert.equal((await ledger()).length, initial.length + 1);
    assert.deepEqual((await records("query")).developments, []);
    const goal = {
      requirementId: feature.requirementId,
      goal: "调整圆角",
      completionCriteria: ["radius.txt is 6"]
    };
    const promoted = await ask(
      "把草稿转入搜索功能开发",
      load("development"),
      read,
      tool("session_notes", { action: "append", text: "RADIUS-NOTE-824" }),
      tool("project_development", { action: "promote_direct", ...goal })
    );
    assert.ok(!promoted.tools.some((entry) => entry.function.name === "project_create"));
    const [opened] = (await records("query")).developments;
    assert.equal(opened.requirementId, feature.requirementId);
    const current = await records("context_handoff", { directoryOnly: true });
    assert.equal(await git(current.directory, "rev-parse", "HEAD"), commit);
    assert.equal(await git(current.directory, "rev-parse", "HEAD^"), base);
    assert.equal(await readFile(join(current.directory, "radius.txt"), "utf8"), "6");
    const reopened = await ask(
      "继续刚才的开发",
      load("development"),
      tool("project_development", { action: "create", ...goal }),
      tool("session_notes", { action: "read" })
    );
    const workText = JSON.stringify(reopened.messages.at(-1));
    assert.match(workText, /RADIUS-NOTE-824/);
    assert.match(workText, /DRAFT-ONLY-482/);
    assert.doesNotMatch(workText, /SESSION-ADDITION-254/);
    const duringDevelopment = await ask("核对会话笔记", sessionNote("read"));
    assert.match(JSON.stringify(duringDevelopment.messages.at(-1)), /BEFORE-DRAFT-517/);
    assert.deepEqual(
      (await records("query")).developments.map((item) => item.developmentId),
      [opened.developmentId]
    );
    const status = await ask(
      "只看刚才的开发进度",
      load("read"),
      tool("project_read", { action: "development_query" }),
      tool("project_read", { action: "development_get", developmentId: opened.developmentId })
    );
    assert.ok(status.tools.some((entry) => entry.function.name === "project_development"));
    assert.deepEqual(status.tools, reopened.tools, "reading progress keeps the current development tools");
    const response = (request) => JSON.parse(withoutMainState(request.messages.at(-1).content));
    assert.equal(response(requests().at(-2)).developments[0].developmentId, opened.developmentId);
    assert.equal(response(status).development.developmentId, opened.developmentId);
    assert.equal((await ledger()).length, initial.length + 1);
  }
);

test(
  "Without a work item Maestro switches project tools by purpose and forgets temporary choices",
  { timeout: 180_000 },
  async (t) => {
    const skill = (mode) => ({ name: "load_skill", arguments: { name: "requirement-delivery", mode } });
    const enable = (...groups) => ({ name: "enable_tools", arguments: { groups } });
    const { dashboard, requests } = await mainWith(t, [
      skill(),
      skill("preview"),
      skill("development"),
      enable("project_create"),
      { text: "FIRST_DONE" },
      enable("agents", "project_admin"),
      { text: "SECOND_DONE" },
      { text: "THIRD_DONE" }
    ]);
    await turn(dashboard, "查看历史，先预览，再准备交付。");
    await turn(dashboard, "管理 Agent 和台账");
    await turn(dashboard, "解释一下原因，先不改。");
    const sent = requests();
    const names = (request) => request.tools.map((tool) => tool.function.name);
    const selected = (request) =>
      names(request)
        .filter((name) => name.startsWith("project_") || name === "manage_agent")
        .sort();
    assert.deepEqual(sent.map(selected), [
      [],
      ["project_read"],
      ["project_preview"],
      ["project_development", "project_read"],
      ["project_create", "project_development", "project_read"],
      [],
      ["manage_agent", "project_admin"],
      []
    ]);
    const actions = (index, name) =>
      sent[index].tools.find((tool) => tool.function.name === name).function.parameters.properties.action
        .enum;
    assert.deepEqual(actions(1, "project_read"), [
      "lookup",
      "context",
      "query",
      "get",
      "board",
      "development_get",
      "development_query"
    ]);
    assert.deepEqual(actions(2, "project_preview"), ["direct", "preview_direct"]);
    assert.ok(!actions(6, "project_admin").includes("create"));
    for (const request of sent) {
      assert.ok(names(request).includes("call_subagent"));
      assert.ok(names(request).includes("grant_capabilities"));
      assert.ok(!names(request).includes("read_image"));
    }
    assert.deepEqual(sent[0].tools, sent.at(-1).tools);
    assert.equal(system(sent[0]), system(sent[4]));
    const instructions = (step) => JSON.parse(withoutMainState(sent[step].messages.at(-1).content)).content;
    assert.match(instructions(1), /## Reading the project/);
    assert.doesNotMatch(instructions(1), /## Direct preview|request_merge/);
    assert.match(instructions(2), /## Direct preview/);
    assert.doesNotMatch(instructions(2), /project_create|request_merge/);
    assert.match(instructions(3), /## Independent review/);
  }
);

test(
  "a user skill named requirement-delivery gets its own content without activating project tools",
  { timeout: 60_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      { name: "load_skill", arguments: { name: "requirement-delivery", mode: "development" } },
      { text: "DONE" }
    ]);
    const custom = join(dashboard.root, "home", "skills", "requirement-delivery");
    await mkdir(custom, { recursive: true });
    await writeFile(
      join(custom, "SKILL.md"),
      "---\nname: requirement-delivery\ndescription: My local skill\n---\n\nUSER_SKILL\n"
    );
    await turn(dashboard, "打开我的同名技能");
    assert.match(requests()[1].messages.at(-1).content, /USER_SKILL/);
    assert.ok(!requests()[1].tools.some((tool) => tool.function.name.startsWith("project_")));
  }
);

test(
  "a new instruction arriving mid-run clears pending registration without waiting for an idle turn",
  { timeout: 60_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      { name: "enable_tools", arguments: { groups: ["project_create", "agents"] } },
      async () => {
        await api(dashboard, `/api/tasks/${TASK_ID}/interject`, { message: "改成只解释已有功能" });
        return { name: "get_task_status", arguments: {} };
      },
      { text: "DONE" }
    ]);
    await turn(dashboard, "准备登记新功能");
    assert.ok(requests()[1].tools.some((item) => item.function.name === "project_create"));
    const updated = requests().find((body) => JSON.stringify(body.messages).includes("改成只解释已有功能"));
    assert.ok(updated, "the user instruction reached Maestro");
    assert.ok(!updated.tools.some((item) => ["project_create", "manage_agent"].includes(item.function.name)));
  }
);

test(
  "Main's system prompt is Formicand's own, in a fixed order, and enabling tools leaves it as it was",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      { name: "enable_tools", arguments: { groups: ["setup"] } },
      { text: "FIRST_DONE" }
    ]);
    await turn(dashboard, "看看这个项目");
    const sent = requests();
    assert.equal(sent.length, 2);
    const prompt = system(sent[0]);
    assert.match(prompt, /^# Formicand Maestro\n/);
    assert.match(prompt, /proactively use `call_subagent`/i);
    assert.match(prompt, /session_notes.*search phrase or known result ID/);
    assert.match(prompt, /missing output.*read_history.*search_history.*unverified/);
    assert.match(prompt, /no-network and source limits across all tools and delegates/);
    assert.equal(prompt.match(/## Web research/g)?.length, 1);
    assert.match(prompt, /<web_search>\nBuilt-in web search is on/);
    const delegate = sent[0].tools.find((tool) => tool.function.name === "call_subagent").function;
    assert.match(delegate.description, /network and provider limits.*evidence or URLs/);
    assert.deepEqual(
      sectionTags(prompt).filter((name) => name !== "available_skills"),
      [...ORDER.slice(0, 2), "project_context", ...ORDER.slice(2)]
    );
    assert.match(prompt, /PROJECT_RULE: keep it small/, "the project's AGENTS.md is in its own section");
    for (const gone of ["tools", "rules", "cwd", "addendum", "docs"])
      assert.doesNotMatch(prompt, new RegExp(`^<${gone}>$`, "m"), `no ${gone} section`);
    assert.equal(sent[1].messages.filter((message) => message.role === "system").length, 1);
    assert.ok(sent[1].tools.length > sent[0].tools.length, "the setup group was loaded");
    assert.equal(system(sent[1]), prompt, "loading tools does not touch the system prompt");
    // A tool's guidance travels in its own description.
    const ask = sent[0].tools.find((tool) => tool.function.name === "askhuman").function.description;
    assert.match(ask, /\n- Ask only when/);
    assert.match(ask, /Continue work independent of the reply/);
    assert.match(ask, /skipped item never grants permission/);
  }
);

test(
  "a new context window starts from a prompt written with the settings of that moment",
  { timeout: 180_000 },
  async (t) => {
    const { dashboard, requests } = await mainWith(t, [
      {
        name: "memory",
        arguments: {
          action: "write",
          scope: "user",
          name: "prefers-tables",
          type: "user",
          description: "MEMORY_LINE likes results in tables",
          body: "The user asked for tables."
        }
      },
      { name: "enable_tools", arguments: { groups: ["project_create", "agents"] } },
      { name: "clear_context", arguments: { action: "window", reason: "next phase" } },
      { text: "FIRST_DONE" },
      { text: "SECOND_DONE" }
    ]);
    await turn(dashboard, "记住我喜欢表格");
    await turn(dashboard, "继续");
    const sent = requests();
    assert.equal(sent.length, 5);
    const before = system(sent[0]);
    assert.doesNotMatch(before, /MEMORY_LINE/);
    // The request right after the window changed, still inside the same turn.
    for (const name of ["project_create", "manage_agent"]) {
      assert.ok(sent[2].tools.some((tool) => tool.function.name === name));
      assert.ok(
        !sent[3].tools.some((tool) => tool.function.name === name),
        `${name} persisted across compaction`
      );
    }
    const after = system(sent[3]);
    assert.match(after, /<memory>\n[^]*MEMORY_LINE[^]*<\/memory>$/);
    assert.equal(
      after.slice(0, after.indexOf("<memory>")),
      before.slice(0, before.indexOf("<memory>")),
      "only the changed section differs"
    );
    assert.equal(system(sent[4]), after, "the next turn keeps the window's prompt");
    for (const request of sent)
      assert.doesNotMatch(JSON.stringify(request.messages), /<settings_update>/, "no update was needed");
  }
);
