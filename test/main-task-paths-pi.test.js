import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { killFixtureChild } from "./fixtures/main-processes.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { LocalWorkspaceStore } from "../dist/src/workspace/workspace-store.js";
import { mainWorkingDirectory, withoutMainState } from "./fixtures/main-state.mjs";

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const resultText = (result) =>
  result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

// Real launcher, extension and Pi built-ins, with only the remote model replaced.
// Project-relative and Task-relative paths deliberately refer to different files.
test(
  "Main Pi tools share project CWD, require Task paths and recover from ambiguous edits",
  { timeout: 60_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "formicand-main-task-paths-")));
    const project = join(root, "Selected Project");
    const workspace = join(root, "Task Workspace");
    const taskId = "path-task";
    const taskRoot = join(workspace, taskId);
    const pythonProbe = spawnSync("python3", ["--version"], { encoding: "utf8", timeout: 5000 });
    const python = pythonProbe.status === 0;
    const executable = python ? "python3" : process.execPath;
    const scriptName = python ? "create_harness_ppt.py" : "create_harness_fixture.mjs";
    const taskRelativeScript = `agents/main/work/${scriptName}`;
    const scriptPath = join(taskRoot, taskRelativeScript);
    const artifactPath = join(taskRoot, "artifacts", "path-proof.txt");
    const scriptSource = python
      ? `from pathlib import Path\nPath(${JSON.stringify(artifactPath)}).parent.mkdir(parents=True, exist_ok=True)\nPath(${JSON.stringify(artifactPath)}).write_text('TASK_ARTIFACT', encoding='utf-8')\nprint('TASK_BEFORE_EDIT')\n`
      : `import {mkdirSync, writeFileSync} from 'node:fs';\nimport {dirname} from 'node:path';\nmkdirSync(dirname(${JSON.stringify(artifactPath)}),{recursive:true});\nwriteFileSync(${JSON.stringify(artifactPath)},'TASK_ARTIFACT');\nconsole.log('TASK_BEFORE_EDIT');\n`;
    const projectScriptSource = python ? "print('PROJECT_SCRIPT')\n" : "console.log('PROJECT_SCRIPT');\n";
    const recoveryPath = join(taskRoot, "agents", "main", "work", "edit-recovery.mjs");
    const recoverySource = `const slides = [
  { title: "First", color: "blue" },
  { title: "Second", color: "blue" },
  { title: "Third", color: "blue" }
];
const footer = "draft";
`;
    const cwdCommand = `${shellQuote(process.execPath)} -e ${shellQuote("const fs=require('node:fs');console.log(JSON.stringify({cwd:process.cwd(),note:fs.readFileSync('project-note.txt','utf8')}))")}`;
    const cases = [
      ["write", { path: "project-note.txt", content: "PROJECT_BEFORE_EDIT\n" }],
      ["read", { path: "project-note.txt" }],
      ["edit", { path: "project-note.txt", oldText: "PROJECT_BEFORE_EDIT", newText: "PROJECT_AFTER_EDIT" }],
      ["bash", { command: cwdCommand, timeout: 10 }],
      ["write", { path: scriptPath, content: scriptSource }],
      ["read", { path: scriptPath }],
      ["edit", { path: scriptPath, oldText: "TASK_BEFORE_EDIT", newText: "TASK_AFTER_EDIT" }],
      ["browse_workspace", { mode: "read", path: taskRelativeScript }],
      ["bash", { command: `${shellQuote(executable)} ${shellQuote(taskRelativeScript)}`, timeout: 10 }],
      ["bash", { command: `${shellQuote(executable)} ${shellQuote(scriptPath)}`, timeout: 10 }],
      ["write", { path: taskRelativeScript, content: projectScriptSource }],
      ["read", { path: taskRelativeScript }],
      ["edit", { path: taskRelativeScript, oldText: "PROJECT_SCRIPT", newText: "PROJECT_SCRIPT_AFTER_EDIT" }],
      ["bash", { command: `${shellQuote(executable)} ${shellQuote(taskRelativeScript)}`, timeout: 10 }]
    ];
    const recoveryStart = cases.length;
    const footerEdit = { oldText: 'const footer = "draft";', newText: 'const footer = "ready";' };
    cases.push(
      ["write", { path: recoveryPath, content: recoverySource }],
      [
        "edit",
        {
          path: recoveryPath,
          edits: [{ oldText: 'color: "blue"', newText: 'color: "green"' }, footerEdit]
        }
      ],
      ["read", { path: recoveryPath }],
      [
        "edit",
        {
          path: recoveryPath,
          edits: [
            {
              oldText: '{ title: "First", color: "blue" }',
              newText: '{ title: "First", color: "green" }'
            },
            footerEdit
          ]
        }
      ]
    );
    const checkout = join(root, "Development");
    await mkdir(checkout);
    const development = {
      developmentId: "dev1",
      status: "active",
      workspace: { state: "ready", directory: checkout }
    };
    cases.push(["enable_tools", { groups: ["project_development"] }]);
    const start = cases.length;
    const open = {
      action: "create",
      requirementId: "req1",
      goal: "fix",
      completionCriteria: ["works"]
    };
    cases.push(
      ["project_development", open],
      ["write", { path: "checkout-only.txt", content: "CHECKOUT" }],
      ["edit", { path: "checkout-only.txt", oldText: "CHECKOUT", newText: "CHANGED" }],
      ["read", { path: "checkout-only.txt" }],
      ["bash", { command: "pwd" }],
      ["find", { pattern: "checkout-only" }],
      ["grep", { pattern: "CHANGED", mode: "exact" }],
      ["ls", {}],
      ["write", { path: join(project, "project-note.txt"), content: "BAD" }],
      ["edit", { path: join(project, "project-note.txt"), oldText: "PROJECT_AFTER_EDIT", newText: "BAD" }],
      ["read", { path: join(project, "project-note.txt") }],
      [
        "project_development",
        {
          action: "request_merge",
          developmentId: "dev1",
          selfCheck: true,
          mergeChecks: [{ name: "verify", command: "true" }]
        }
      ],
      ["write", { path: "merged.txt", content: "PROJECT" }],
      ["enable_tools", { groups: ["project_preview"] }],
      ["project_preview", { action: "direct" }],
      ["write", { path: "direct.txt", content: "DIRECT" }],
      ["enable_tools", { groups: ["project_development"] }],
      [
        "project_development",
        {
          action: "promote_direct",
          requirementId: "req2",
          goal: "deliver",
          completionCriteria: ["done"]
        }
      ],
      [
        "project_development",
        { action: "pause", developmentId: "dev2", expectedRevision: 1, reason: "hold" }
      ],
      ["write", { path: "paused.txt", content: "PROJECT" }],
      ["enable_tools", { groups: ["project_development"] }],
      ["project_development", { ...open, requirementId: "req2" }],
      ["read", { path: "direct.txt" }],
      [
        "project_development",
        { action: "withdraw", developmentId: "dev2", expectedRevision: 3, reason: "stop" }
      ],
      ["write", { path: "withdrawn.txt", content: "PROJECT" }]
    );
    const requests = [];
    const results = [];
    const failures = [];
    let child;
    let output = "";
    let pendingLine = "";
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      if (!request.url.includes("chat/completions") && !request.url.includes("/api/tasks/"))
        return response.end("{}");
      const body = JSON.parse(raw || "{}");
      if (request.url.includes("/api/tasks/")) {
        let result = {};
        if (body.action === "direct") result = { direct: { directory: checkout } };
        if (body.action === "promote_direct" || body.requirementId === "req2" || body.action === "update") {
          result = {
            development: { ...development, developmentId: "dev2", status: body.status ?? "active" }
          };
        } else if (body.action === "find_by_requirement") {
          response.statusCode = 404;
          result = { code: "not_found" };
        }
        if (body.action === "create" || body.action === "get") result = { development };
        if (body.action === "request") {
          development.status = "merged";
          result = { pending: true };
        }
        response.end(JSON.stringify(result));
        return;
      }
      requests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason = null) =>
        response.write(
          `data: ${JSON.stringify({ id: `paths-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "task-path-fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        );
      send({ role: "assistant" });
      try {
        if (requests.length === 1) {
          const system = body.messages
            .filter((message) => message.role === "system")
            .map((message) => message.content)
            .join("\n");
          assert.ok(system.includes(`Project directory: ${project}`));
          assert.ok(system.includes(`Task workspace: ${taskRoot}`));
          assert.doesNotMatch(system, /Current working directory:/);
          assert.equal(mainWorkingDirectory(body), project);
          assert.ok(system.includes(scriptPath.slice(0, -scriptName.length - 1)));
          assert.equal(
            (await stat(dirname(scriptPath))).isDirectory(),
            true,
            "Main's advertised work directory must exist before its first model request"
          );
        }
        const index = requests.length - 1;
        if (index === recoveryStart + 2) {
          const feedback = body.messages.find(
            (message) => message.role === "tool" && message.tool_call_id === `path-case-${recoveryStart + 1}`
          );
          assert.match(
            String(feedback?.content),
            /Found 3 occurrences of edits\[0\].*Each oldText must be unique/
          );
          assert.equal(
            await readFile(recoveryPath, "utf8"),
            recoverySource,
            "an ambiguous edit must reject the whole batch, including the unique footer edit"
          );
        }
        if (index === recoveryStart + 3) {
          const reread = body.messages.find(
            (message) => message.role === "tool" && message.tool_call_id === `path-case-${recoveryStart + 2}`
          );
          assert.equal(
            withoutMainState(reread?.content ?? ""),
            recoverySource,
            "the model must receive the unchanged source before retrying with unique context"
          );
        }
        if (index < cases.length) {
          const [name, args] = cases[index];
          assert.ok(
            body.tools.some((tool) => tool.function.name === name),
            `missing ${name} at step ${index}`
          );
          send({
            tool_calls: [
              {
                index: 0,
                id: `path-case-${index}`,
                type: "function",
                function: { name, arguments: JSON.stringify(args) }
              }
            ]
          });
          send({}, "tool_calls");
        } else {
          assert.equal(index, cases.length);
          send({ content: "已核对项目目录与任务目录的路径行为。" });
          send({}, "stop");
        }
      } catch (error) {
        failures.push(error.message);
        send({ content: "路径契约回归失败。" });
        send({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    });
    t.after(async () => {
      if (child?.pid) await killFixtureChild(child);
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(project, { recursive: true });
    await writeFile(join(root, "config.json"), "{}");
    const store = new LocalWorkspaceStore(workspace);
    await store.createTask(taskId, { goal: "路径契约隔离验收" });
    await store.createRun(taskId, "paths-run");
    const port = await listenOnFixtureHttpPort(server);
    child = spawn(
      process.execPath,
      [
        "scripts/start-pi.mjs",
        "--print",
        "--mode",
        "json",
        "--session-id",
        "paths-run",
        "--session-dir",
        join(root, "sessions"),
        "在所选项目和任务工作目录中验证文件读写与运行路径。"
      ],
      {
        cwd: resolve("."),
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          FORMICAND_CONFIG: join(root, "config.json"),
          FORMICAND_WORKSPACE: workspace,
          FORMICAND_PROJECT_DIR: project,
          FORMICAND_AGENT_LAUNCH: "1",
          FORMICAND_TASK_ID: taskId,
          FORMICAND_RUN_ID: "paths-run",
          FORMICAND_API_BASE: `http://127.0.0.1:${port}/v1`,
          FORMICAND_API_KEY: "local-path-fixture",
          FORMICAND_MODEL: "task-path-fixture",
          FORMICAND_DASHBOARD_URL: `http://127.0.0.1:${port}`,
          FORMICAND_API_TOKEN: "fixture",
          FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
          FORMICAND_DISABLE_SESSION_TITLES: "1",
          FORMICAND_REASONING_EFFORT: "off",
          FORMICAND_SUPPORTS_REASONING_EFFORT: "0",
          FORMICAND_WEB_TOOLS: "0",
          PI_CODING_AGENT_DIR: join(root, "pi"),
          PI_OFFLINE: "1"
        }
      }
    );
    child.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-10_000);
      pendingLine += chunk;
      const lines = pendingLine.split("\n");
      pendingLine = lines.pop();
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (event.type === "tool_execution_end") results.push(event);
        } catch {
          /* startup diagnostics are not JSON events */
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      output = (output + chunk).slice(-10_000);
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 0, output);
    assert.deepEqual(failures, [], output);
    assert.equal(requests.length, cases.length + 1, output);
    assert.deepEqual(
      results.map((event) => event.toolName),
      cases.map(([name]) => name)
    );
    assert.deepEqual(
      results.filter((event) => event.isError).map((event) => event.toolCallId),
      ["path-case-8", `path-case-${recoveryStart + 1}`, `path-case-${start + 8}`, `path-case-${start + 9}`]
    );
    const answer = (i) => resultText(results[start + i].result);
    assert.equal(await readFile(join(checkout, "checkout-only.txt"), "utf8"), "CHANGED");
    assert.equal(answer(3), "CHANGED");
    assert.equal(answer(4).trim(), checkout);
    for (const i of [5, 6, 7]) assert.match(answer(i), /checkout-only.txt/);
    for (const i of [8, 9]) assert.ok(answer(i).includes(checkout), answer(i));
    assert.match(answer(10), /PROJECT_AFTER_EDIT/);
    assert.equal(answer(22), "DIRECT");
    for (const name of ["merged", "paused", "withdrawn"])
      assert.equal(await readFile(join(project, name + ".txt"), "utf8"), "PROJECT");
    assert.match(resultText(results[1].result), /PROJECT_BEFORE_EDIT/);
    assert.deepEqual(JSON.parse(resultText(results[3].result)), {
      cwd: project,
      note: "PROJECT_AFTER_EDIT\n"
    });
    assert.match(resultText(results[5].result), /TASK_BEFORE_EDIT/);
    const browsed = JSON.parse(resultText(results[7].result));
    assert.equal(browsed.path, join("agents", "main", "work", scriptName));
    assert.match(browsed.content, /TASK_AFTER_EDIT/);
    assert.ok(
      resultText(results[8].result).includes(join(project, taskRelativeScript)),
      "failed relative command must report the project path, not a fabricated missing interpreter"
    );
    assert.match(resultText(results[9].result), /TASK_AFTER_EDIT/);
    assert.match(resultText(results[11].result), /PROJECT_SCRIPT/);
    assert.match(resultText(results[13].result), /PROJECT_SCRIPT_AFTER_EDIT/);
    assert.equal(await readFile(join(project, "project-note.txt"), "utf8"), "PROJECT_AFTER_EDIT\n");
    assert.equal(
      await readFile(scriptPath, "utf8"),
      scriptSource.replace("TASK_BEFORE_EDIT", "TASK_AFTER_EDIT")
    );
    assert.equal(
      await readFile(join(project, taskRelativeScript), "utf8"),
      projectScriptSource.replace("PROJECT_SCRIPT", "PROJECT_SCRIPT_AFTER_EDIT")
    );
    assert.equal(await readFile(artifactPath, "utf8"), "TASK_ARTIFACT");
    assert.equal(results[recoveryStart + 3].isError, false);
    assert.equal(
      await readFile(recoveryPath, "utf8"),
      recoverySource
        .replace('title: "First", color: "blue"', 'title: "First", color: "green"')
        .replace(footerEdit.oldText, footerEdit.newText)
    );
    if (process.env.FORMICAND_TASK_PATHS_RECEIPT) {
      const receiptPath = resolve(process.env.FORMICAND_TASK_PATHS_RECEIPT);
      await mkdir(dirname(receiptPath), { recursive: true });
      await writeFile(
        receiptPath,
        `${JSON.stringify({ observedAt: new Date().toISOString(), scope: "isolated production launcher/extension/Pi tools, local model fixture only; no real model, user task, config or artifact changed", projectDirectory: project, taskWorkspace: taskRoot, interpreter: executable, pythonVersion: python ? pythonProbe.stdout.trim() : null, requests: requests.length, expectedMissingRelativeTaskPrefix: { callId: "path-case-8", isError: results[8].isError, output: resultText(results[8].result) }, absoluteTaskScriptRecovered: resultText(results[9].result).trim(), projectRelativeScriptSucceeded: resultText(results[13].result).trim(), artifact: { content: await readFile(artifactPath, "utf8"), generatedPpt: false }, toolResults: results.map((event) => ({ toolCallId: event.toolCallId, tool: event.toolName, isError: event.isError })) }, null, 2)}\n`
      );
    }
  }
);
