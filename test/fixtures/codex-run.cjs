// A stdio app-server peer. The runner, the Git repository, and the HTTP MCP service are real.
const { randomUUID } = require("node:crypto");
const { appendFileSync, existsSync, realpathSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { spawn, execFileSync } = require("node:child_process");
const home = process.env.HOME;
const args = process.argv.slice(2);
const flag = (name) => existsSync(join(home, name));
const log = (kind, fields = {}) =>
  appendFileSync(join(home, "calls.jsonl"), JSON.stringify({ kind, pid: process.pid, ...fields }) + "\n");
const version = "0.180.0";
if (args[0] === "--version") {
  console.log("codex-cli " + version);
  return;
}
if (args[0] !== "app-server") throw new Error("bad CLI");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
let threadId,
  turnId,
  mode,
  config,
  service,
  tools,
  count = 0,
  agent = false,
  starts = 0,
  mcpChecks = 0,
  inventory = 0,
  running = true;
const replies = new Map();
async function wait(name) {
  while (!flag(name)) await delay(25);
}
function notify(method, data = {}) {
  send({ method, params: { threadId, turnId, ...data } });
}
function request(method, data) {
  const id = data.itemId === "overlap" ? 5 : "client-" + randomUUID();
  return new Promise((resolve) => {
    replies.set(id, resolve);
    send({ method, params: { threadId, turnId, ...data }, id });
  });
}
async function mcp(method, params = {}, auth = true) {
  const res = await fetch(service.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(auth ? { Authorization: "Bearer " + process.env[service.bearer_token_env_var] } : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!auth) return res.status;
  if (!res.ok) throw new Error("MCP " + res.status);
  const data = await res.json();
  if (!data.result) throw new Error("missing MCP result");
  return data.result;
}
const call = (name, args) => mcp("tools/call", { name, arguments: args });
function complete(text = "Completed the assigned work.", id = turnId) {
  const item = { type: "agentMessage", id: id + "-last", phase: "final_answer", text };
  notify("item/completed", { turnId: id, item });
  notify("turn/completed", { turnId: id, turn: { id, status: "completed", items: [item] } });
}
function fail(code, message, extra = {}) {
  const error = { codexErrorInfo: code, message: "fixture-error-secret " + message, ...extra };
  notify("error", { error, willRetry: false });
  notify("turn/completed", { turn: { id: turnId, status: "failed", error } });
}
function stuck() {
  process.on("SIGTERM", () => {});
  const job = ["-e", 'process.on("SIGTERM",()=>{});setTimeout(()=>process.exit(8),20000)'];
  const child = spawn(process.execPath, job, { stdio: "ignore" });
  const detached = spawn(process.execPath, job, { stdio: "ignore", detached: true });
  setTimeout(() => process.exit(8), 20000);
  log("stuck", { child: child.pid, detached: detached.pid });
}
const usage = {
  totalTokens: 24,
  inputTokens: 19,
  cachedInputTokens: 7,
  outputTokens: 5,
  reasoningOutputTokens: 2
};
async function command(command, itemId, fields = {}) {
  return request("item/commandExecution/requestApproval", { itemId, command, cwd: process.cwd(), ...fields });
}
async function patch(itemId, changes) {
  const item = { type: "fileChange", id: itemId, status: "inProgress", changes };
  notify("item/started", { item });
  const result = await request("item/fileChange/requestApproval", { itemId });
  notify("item/completed", {
    item: { ...item, status: result.decision === "accept" ? "completed" : "declined" }
  });
  return result;
}
async function checkApprovals() {
  const file = (path, kind = { type: "add" }) => ({ path, kind, diff: "test\n" });
  const allow = await command("npm test", "overlap");
  notify("item/completed", {
    item: {
      id: "native",
      type: "commandExecution",
      command: "echo x > protected.txt",
      cwd: process.cwd(),
      status: "failed",
      aggregatedOutput: "Command denied by sandbox",
      exitCode: 1
    }
  });
  const protectedFile = await patch("guarded", [file("protected.txt")]);
  const shell = await command("/bin/zsh -lc 'echo overwrite > protected.txt'", "shell");
  const byName = await command("killall node", "kill");
  const external = join(home, "elsewhere.txt");
  const outside = await command("echo outside > " + external, "outside");
  const move = await patch("move", [file("old", { type: "update", move_path: external })]);
  const good = await patch("good", [file("ok.txt")]);
  const missing = await request("item/fileChange/requestApproval", { itemId: "unknown" });
  const alias = await patch("alias", [file("outside-link/other")]);
  const approve = (itemId, path) =>
    request("item/permissions/requestApproval", {
      itemId,
      cwd: process.cwd(),
      permissions: { fileSystem: { entries: [{ access: "write", path: { type: "path", path } }] } }
    });
  const session = await approve("elevate", home);
  const local = await approve("local", join(process.cwd(), "ok.txt"));
  const extra = await command("npm test", "extra", {
    additionalPermissions: { fileSystem: { write: [home] } }
  });
  const foreign = await command("ls", "foreign", { turnId: "different" });
  const interactive = await request("item/tool/requestUserInput", { itemId: "prompt" });
  log("decisions", {
    allow,
    protectedFile,
    shell,
    byName,
    outside,
    move,
    good,
    missing,
    alias,
    session,
    local,
    extra,
    foreign,
    interactive
  });
}
function commit() {
  const env = { ...process.env, ...config.shell_environment_policy.set };
  const git = (...args) => execFileSync("git", args, { env, encoding: "utf8" }).trim();
  const file = join(process.cwd(), "tracked.txt");
  writeFileSync(file, "fixture\n");
  git("add", "tracked.txt");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=user@example.invalid",
    "commit",
    "-m",
    "Work",
    "-m",
    "Co-authored-by: Fixture <fixture@example.invalid>\nCo-authored-by: Codex <noreply@openai.com>"
  );
  const [dir, common] = git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split(
    /\r?\n/
  );
  const output = config.sandbox_workspace_write.writable_roots.find((p) => p.endsWith("deliverables"));
  writeFileSync(join(output, "report.txt"), "reported");
  log("commit", { dir, common, output, body: git("log", "-1", "--format=%B") });
}
async function stream() {
  const early = { type: "agentMessage", id: "stream", phase: "commentary", text: "Streaming progress" };
  notify("item/started", { item: { ...early, text: "" } });
  for (const delta of early.text) notify("item/agentMessage/delta", { itemId: early.id, delta });
  log("stream");
  await wait("finish");
  notify("item/completed", { item: early });
  notify("item/reasoning/summaryTextDelta", { itemId: "reason", delta: "Checking the build." });
  notify("item/reasoning/textDelta", { itemId: "reason", delta: "private-content" });
  notify("item/completed", {
    item: { id: "reason", type: "reasoning", summary: ["Checking the build."], content: ["private-content"] }
  });
  notify("turn/plan/updated", { plan: [{ step: "Run tests", status: "inProgress" }] });
  notify("thread/compacted");
  notify("item/completed", { item: { id: "compact", type: "contextCompaction" } });
  const command = {
    type: "commandExecution",
    id: "inspect",
    command: "cat a",
    commandActions: [{ type: "read", path: "a" }]
  };
  notify("item/started", { item: command });
  notify("item/commandExecution/outputDelta", { itemId: "inspect", delta: "working" });
  notify("item/completed", {
    item: { ...command, status: "completed", exitCode: 0, aggregatedOutput: "result" }
  });
  const tool = {
    type: "mcpToolCall",
    server: "formicand",
    tool: "browse_workspace",
    id: "browse",
    arguments: { mode: "tree" }
  };
  notify("item/started", { item: tool });
  notify("item/mcpToolCall/progress", { itemId: "browse", message: "reading" });
  notify("item/completed", {
    item: { ...tool, status: "completed", result: { content: [{ type: "text", text: "tree" }] } }
  });
  const item = {
    id: "file",
    type: "fileChange",
    changes: [
      {
        path: "app.js",
        kind: { type: "update" },
        diff: "--- a/app.js\n+++ b/app.js\n@@ -1 +1,2 @@\n-before\n+++ after\n+two\n"
      },
      { path: "added", kind: { type: "add" }, diff: "raw\ntext\n" },
      { path: "deleted", kind: { type: "delete" }, diff: "removed" }
    ]
  };
  notify("item/fileChange/patchUpdated", { itemId: item.id, changes: item.changes });
  notify("item/completed", { item: { ...item, status: "completed" } });
  notify("thread/tokenUsage/updated", { tokenUsage: { total: usage, last: usage } });
  notify("thread/tokenUsage/updated", { tokenUsage: { total: { ...usage, totalTokens: 48 }, last: usage } });
  const answer = "结果\u2028OK\u2029Done";
  const bytes = Buffer.from(
    JSON.stringify({
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId: "final", delta: answer }
    }) + "\r\n"
  );
  const mid = bytes.indexOf(Buffer.from("结")) + 1;
  process.stdout.write(bytes.subarray(0, mid));
  await delay(20);
  process.stdout.write(bytes.subarray(mid));
  const last = { id: "final", type: "agentMessage", phase: "final_answer", text: answer };
  notify("item/completed", { item: last });
  notify("turn/completed", { turn: { id: turnId, status: "completed", items: [early, item, last] } });
}
async function run(p, ok) {
  turnId = randomUUID();
  count++;
  const text = p.input[0].text;
  log("prompt", {
    text,
    threadId,
    turnId,
    effort: p.effort,
    system: p.additionalContext?.formicand?.value,
    summary: p.summary,
    permission: p.permissions,
    sandbox: p.sandboxPolicy,
    approval: p.approvalPolicy
  });
  mode = text.split("Task from Maestro: ")[1]?.split("\n")[0] ?? "continuation";
  const turn = { id: turnId, status: "inProgress", items: [] };
  if (mode === "early-done") {
    complete("Early reply.");
    await delay(100);
    return ok({ turn });
  }
  notify("turn/started", { turn });
  if (mode === "approvals") await checkApprovals();
  if (mode === "missing-turn") return ok({ turn: { id: turnId } });
  await delay(25);
  ok({ turn });
  if (count > 1) return complete("Continued the task.");
  notify("thread/tokenUsage/updated", { tokenUsage: { total: usage, last: usage } });
  if (mode === "stream") return stream();
  if (mode === "background") {
    const item = {
      type: "commandExecution",
      id: "bg",
      command: "npm run build",
      processId: "12",
      status: "inProgress"
    };
    notify("item/started", { item });
    complete("Foreground done.");
    await wait("finish");
    notify("item/completed", {
      item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "Built successfully" }
    });
    running = false;
    return;
  }
  if (mode === "wrong-thread") {
    notify("turn/completed", { threadId: "other", turn: { id: turnId, status: "failed" } });
    notify("turn/completed", { turn: { id: "old", status: "interrupted" } });
    notify("item/completed", { turnId: "old", item: { type: "agentMessage", id: "x", text: "old answer" } });
    log("waiting");
    await wait("finish");
  }
  if (mode === "initial-commit") {
    execFileSync("git", ["init", "-b", "main"]);
    commit();
  }
  if (mode === "commit") commit();
  if (mode === "reroute") notify("model/rerouted", { fromModel: "mini", toModel: "other" });
  if (mode === "retry") {
    notify("error", {
      willRetry: true,
      error: { codexErrorInfo: "serverOverloaded", message: "fixture-error-secret" }
    });
    await delay(210);
  }
  if (mode === "hold" || mode === "steer" || mode === "pause" || mode === "late-steer") {
    log("waiting");
    if (mode === "hold") {
      await wait("finish");
      complete();
    }
    return;
  }
  if (mode === "crash") process.exit(31);
  if (mode === "stale-crash") {
    notify("account/rateLimits/updated", {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 2000000000 } }
    });
    process.stderr.write("old quota exceeded, fixture-error-secret\n");
    await delay(50);
    process.exit(32);
  }
  if (mode === "truncate") {
    process.stdout.write("incomplete\n");
    stuck();
    return;
  }
  if (mode === "quota" || mode.startsWith("stale-")) {
    notify("account/rateLimits/updated", {
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 2000000000 } }
    });
  }
  const reason = {
    quota: "usageLimitExceeded",
    "quota-fallback": "usageLimitExceeded",
    "quota-no-reset": "usageLimitExceeded",
    "stale-network": { responseStreamDisconnected: { httpStatusCode: null } },
    "stale-overload": "serverOverloaded",
    "stale-model": "modelNotFound",
    "stale-auth": "unauthorized",
    "stale-rate": "rateLimitExceeded",
    "stale-context": "contextWindowExceeded",
    "stale-other": "sandboxError"
  }[mode];
  if (mode === "quota-date")
    return fail(
      "usageLimitExceeded",
      "You’ve hit your usage limit. Upgrade or try again at May 18th, 2033 3:33 AM."
    );
  if (mode === "quota-unix") return fail({ usageLimitExceeded: { resetsAt: 2000000000 } }, "limit");
  if (reason) return fail(reason, mode === "stale-other" ? "quota exceeded in child output" : mode);
  if (mode.startsWith("tell ")) {
    const peer = await call("send_peer_message", {
      targetCallId: mode.slice(5),
      message: "Peer checked parser.ts"
    });
    const browse = await call("browse_workspace", { mode: "tree", depth: 1 });
    log("peer", { peer, browse });
  }
  if (mode === "ask-budget") {
    const ask = (question, assumption) => call("ask_main", { question, assumption });
    const blank = await ask("  ", "a"),
      missing = await ask("Which?", "\t");
    const answers = await Promise.all([ask("Which file?", "a"), ask("Which path?", "b")]);
    log("budget", { blank, missing, answers });
  }
  if (mode === "read-only" || mode === "review") {
    const edit = await patch("file", [{ path: "test.txt", kind: { type: "add" }, diff: "test" }]);
    const bash = await command("npm test", "run-test");
    log("role", { edit, bash });
  }
  if (mode === "block" || mode === "ignore-exit") {
    stuck();
    if (mode === "block") return;
  }
  if (mode === "ask") {
    log("answer", {
      answer: await call("ask_main", { question: "Which export?", assumption: "Use default." })
    });
  }
  if (mode === "review") {
    const invalid = await call("submit_review", { verdict: "invalid" });
    const review = await call("submit_review", { verdict: "pass", report: "Verified test", findings: [] });
    log("review", { invalid, review });
  }
  complete();
}
async function handle(msg) {
  if (!msg.method) {
    replies.get(msg.id)?.(msg.result ?? { error: msg.error });
    replies.delete(msg.id);
    return;
  }
  const { method, params: p } = msg;
  const ok = (result) => send({ id: msg.id, result });
  const err = (code, message) => send({ id: msg.id, error: { code, message } });
  if (method === "initialize") {
    agent = p.capabilities?.experimentalApi === true;
    log("init", { args, client: p.clientInfo.name, agent });
    if (agent && flag("stall-init")) {
      stuck();
      return;
    }
    if (agent && flag("omit-init")) stuck();
    await delay(15);
    return ok(
      agent && flag("omit-init")
        ? {}
        : { userAgent: "formicand/" + version + " (fixture)", codexHome: process.env.CODEX_HOME }
    );
  }
  if (method === "initialized") return;
  if (method === "account/read")
    return ok(
      agent && flag("omit-account")
        ? {}
        : {
            account:
              flag("logged-out") || (agent && flag("expired")) ? null : { type: "chatgpt", planType: "plus" }
          }
    );
  if (method === "model/list") {
    log("probe");
    return ok({
      data: [
        {
          id: "mini",
          displayName: "Mini",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          defaultReasoningEffort: "low"
        }
      ]
    });
  }
  if (method === "account/rateLimits/read") {
    if (agent) log("limits");
    return ok({
      rateLimits: {
        limitId: "codex",
        primary: mode === "quota-fallback" ? { usedPercent: 100, resetsAt: 2000000000 } : { usedPercent: 4 }
      }
    });
  }
  if (method === "thread/start" || method === "thread/resume") {
    threadId = flag("new-id") ? randomUUID() : (p.threadId ?? randomUUID());
    if (flag("no-session")) return err(-32602, "no rollout found for thread");
    if (flag("no-model")) return err(-32602, "model not found");
    config = p.config;
    service = config.mcp_servers.formicand;
    const sandbox =
      p.sandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : !config.sandbox_workspace_write
          ? { type: "readOnly", networkAccess: true }
          : {
              type: "workspaceWrite",
              writableRoots: config.sandbox_workspace_write.writable_roots,
              networkAccess: true,
              excludeTmpdirEnvVar: true,
              excludeSlashTmp: true
            };
    const own = process.env.CODEX_HOME;
    log("run", {
      method,
      threadId,
      cwd: process.cwd(),
      home,
      own,
      configLoaded: existsSync(join(own, "config.toml")),
      args,
      model: p.model,
      effort: config.model_reasoning_effort,
      sandbox,
      approval: p.approvalPolicy,
      authTarget: existsSync(join(own, "auth.json")) ? realpathSync(join(own, "auth.json")) : null,
      sessionTarget: existsSync(join(own, "sessions")) ? realpathSync(join(own, "sessions")) : null,
      hooks: config.features.hooks,
      notify: config.notify,
      profile: p.permissions,
      fs: config.permissions?.[p.permissions]?.filesystem,
      exclude: config.shell_environment_policy.exclude,
      hasGitHook: !!config.shell_environment_policy.set.GIT_CONFIG_COUNT,
      timeout: service.tool_timeout_sec,
      servers: Object.keys(config.mcp_servers),
      leaked: Object.keys(process.env).filter((k) =>
        /^(FORMICAND_|PI_|ELECTRON_|NODE_OPTIONS|CLAUDECODE|CLAUDE_CODE_|CODEX_THREAD_ID|ANTHROPIC_|OPENAI_|AWS_ACCESS_KEY_ID)|_KEY$/i.test(
          k
        )
      ),
      secretArg:
        args.join(" ").includes(process.env[service.bearer_token_env_var]) ||
        JSON.stringify(msg).includes(process.env[service.bearer_token_env_var])
    });
    tools = (await mcp("tools/list")).tools;
    log("list", { names: tools.map((t) => t.name), denied: await mcp("tools/list", {}, false) });
    await delay(25);
    if (flag("extra-root")) sandbox.writableRoots.push(home);
    if (flag("omit-network")) delete sandbox.networkAccess;
    ok({
      thread: { id: threadId },
      cwd: process.cwd(),
      model: flag("wrong-model") ? "another" : p.model,
      approvalPolicy: flag("omit-policy") ? undefined : p.approvalPolicy,
      approvalsReviewer: p.approvalsReviewer,
      activePermissionProfile: p.permissions && !flag("omit-profile") ? { id: p.permissions } : null,
      sandbox,
      reasoningEffort: flag("omit-effort") ? undefined : config.model_reasoning_effort
    });
    return;
  }
  if (method === "mcpServerStatus/list") {
    const row = {
      name: "formicand",
      httpUrl: service.url,
      runtimeStatus: "connected",
      tools: Object.fromEntries(tools.map((t) => [t.name, t]))
    };
    if (flag("omit-mcp")) {
      delete row.runtimeStatus;
      stuck();
    }
    if (flag("omit-tool")) delete row.tools.ask_main;
    if (flag("wrong-mcp")) row.httpUrl += "x";
    if (flag("starting") && !mcpChecks++) row.runtimeStatus = "starting";
    await delay(20);
    return ok({ data: [row], nextCursor: null });
  }
  if (method === "turn/start") {
    starts++;
    log("start", { starts });
    if (flag("overloaded") || (flag("retry-start") && starts < 3)) return err(-32001, "server overloaded");
    return run(p, ok);
  }
  if (method === "turn/steer") {
    log("steering", { text: p.input[0].text, expected: p.expectedTurnId });
    await wait("accept");
    if (mode === "late-steer") {
      complete("first answer");
      await delay(45);
      return err(-32602, "no active turn");
    }
    ok(flag("omit-steer") ? {} : { turnId });
    await delay(35);
    return complete("Used Maestro guidance.");
  }
  if (method === "turn/interrupt") {
    log("interrupted", { threadId: p.threadId, turnId: p.turnId });
    if (mode === "block") return;
    ok({});
    await delay(30);
    notify("turn/completed", { turn: { id: p.turnId, status: "interrupted", items: [] } });
    return;
  }
  if (method === "thread/backgroundTerminals/list") {
    if (mode === "background" && running) {
      if (!p.cursor) return ok({ data: [], nextCursor: "page2" });
      log("inventory", { inventory: ++inventory });
      return ok({ data: [{ itemId: "bg", processId: "12", command: "npm run build" }], nextCursor: null });
    }
    return ok({ data: [], nextCursor: null });
  }
  log("unknown", { method });
  err(-32601, "unknown method");
}
createInterface({ input: process.stdin }).on("line", (line) => {
  handle(JSON.parse(line)).catch((e) => {
    log("error", { message: e.message });
    process.exit(23);
  });
});
