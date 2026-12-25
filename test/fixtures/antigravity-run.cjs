// A real stdio peer. Use separate processes for version, discovery, quota and work.
const { spawn, execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const home = process.env.HOME;
const flag = (name) => existsSync(join(home, name));
async function wait(name) {
  while (!flag(name)) await delay(25);
}
const log = (kind, fields = {}) =>
  appendFileSync(join(home, "calls.jsonl"), JSON.stringify({ kind, pid: process.pid, ...fields }) + "\n");
const args = process.argv.slice(2);
const version = flag("old-version") ? "1.5.0" : flag("legacy-load") ? "1.5.14" : "1.6.4";
if (args[0] === "--version") return console.log("agy " + version);
if (args.includes("usage")) {
  return console.log(
    JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { plan: "Pro", groups: [] } } })
  );
}
if (args[0] !== "acp") throw Error("Wrong command");
const option = (name) => args[args.indexOf(name) + 1];
const profile = option("--gemini-dir");
const app = join(profile, option("--app-data-dir"));
const config = join(profile, "config");
const nativeLog = option("--log-file");
const agent = !!process.env.JAVA_HOME;
if (
  process.env.HOME === profile ||
  profile !== process.env.GEMINI_HOME ||
  process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true"
)
  throw Error("Shared home");
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const replies = new Map();
let sessionId;
const update = (value, sid = sessionId) =>
  send({ method: "session/update", params: { sessionId: sid, update: value } });
const message = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const usage = () => update({ sessionUpdate: "usage_update", used: 2000, size: 5000 });
const running = (toolCallId, title, rawInput, fields = {}) =>
  update({ sessionUpdate: "tool_call", toolCallId, title, status: "in_progress", rawInput, ...fields });
const done = (toolCallId, rawOutput) =>
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput });
let model = "flash",
  effort = "low",
  mode = agent && flag("other-mode") ? "auto" : "default";
const select = (id, currentValue, choices) => ({
  id,
  name: id,
  type: "select",
  category: id,
  currentValue,
  options: choices.map((value) => ({ value, name: value }))
});
const options = () =>
  [
    select("model", model, agent && flag("no-model") ? ["flash"] : ["flash", "pro"]),
    select("thought_level", effort, ["low", "high"]),
    select("mode", mode, ["default", "accept-edits", "auto", "plan"])
  ].filter(
    (item) =>
      !agent ||
      (!flag("omit-" + item.id) &&
        !(item.id === "mode" && (flag("legacy-mode") || (flag("drop-mode") && model === "pro"))))
  );
const caps = {
  loadSession: true,
  sessionCapabilities: { resume: {}, close: {} },
  mcpCapabilities: { http: true },
  _meta: { antigravity: { systemPrompt: { append: true }, turnUsage: true } }
};
if (flag("load") || flag("legacy-load")) delete caps.sessionCapabilities.resume;
if (flag("no-append")) delete caps._meta.antigravity.systemPrompt.append;
if (agent && flag("no-http")) delete caps.mcpCapabilities.http;
if (agent && flag("no-resume")) {
  delete caps.loadSession;
  delete caps.sessionCapabilities.resume;
}
let service,
  commands = false,
  current,
  count = 0;
async function mcp(method, params = {}, auth = true) {
  const response = await fetch(service.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(auth ? Object.fromEntries(service.headers.map((h) => [h.name, h.value])) : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 })
  });
  if (!auth) return response.status;
  const body = await response.json();
  if (!body.result) throw Error("MCP request failed");
  return body.result;
}
const call = (name, input) => mcp("tools/call", { name, arguments: input });
function stuck() {
  process.on("SIGTERM", () => {});
  const job = ["-e", 'process.on("SIGTERM",()=>{});setTimeout(()=>process.exit(8),20000)'];
  const child = spawn(process.execPath, job, { stdio: "ignore" });
  const detached = spawn(process.execPath, job, { stdio: "ignore", detached: true });
  setTimeout(() => process.exit(8), 20000);
  log("stuck", { child: child.pid, detached: detached.pid, profile });
}
async function request(method, params) {
  const id = randomUUID();
  const promise = new Promise((resolve) => replies.set(id, resolve));
  send({ id, method, params });
  return promise;
}
async function permission(toolCall, fields = {}) {
  const result = await request("session/request_permission", {
    sessionId,
    toolCall,
    options: ["allow_always", "reject_once", "allow_once"].map((kind, i) => ({
      name: kind,
      kind,
      optionId: "choice-" + i
    })),
    ...fields
  });
  return result.outcome?.optionId ?? result.outcome?.outcome;
}

// Protocol stress case. All requests, including incomplete frames from
// older clients, are in flight before any reply. No tools run in this batch.
// The native execution path in antigravity-native.cjs also runs hooks.
async function approvalFrames() {
  const ids = [];
  function ask(call, fields) {
    if (!fields?.sessionId) ids.push(call.toolCallId);
    return permission(call, fields);
  }
  const cwd = process.cwd();
  const protectedFile = pathToFileURL(join(cwd, "protected.txt")).href;
  const patch = (id, path, extra = {}) =>
    ask({ toolCallId: id, title: "Run edit_file?", rawInput: { Path: path }, ...extra });
  const shell = (id, cmd, base = cwd) =>
    ask({
      toolCallId: id,
      title: "Running run_command",
      kind: "execute",
      rawInput: { command_line: cmd, WorkingDirectory: base }
    });
  running("partial", "Running write_file", { TargetFile: protectedFile });
  const partial = ask({ toolCallId: "partial" });
  running("override", "Run write_file?", { Path: protectedFile });
  const override = ask({ toolCallId: "override", rawInput: { Path: "file" } });
  running("preview", "Run run_command?", { CommandLine: "npm test && echo leaked > protected.txt" });
  const preview = ask({
    toolCallId: "preview",
    rawInput: { CommandLine: "npm test\n\n[Command truncated]" }
  });
  const cases = {
    partial,
    override,
    preview,
    subject: ask(
      { toolCallId: "subject", title: "Run read_file?" },
      { subject: { type: "command", command: "pkill fixture", cwd } }
    ),
    unknownSubject: ask(
      { toolCallId: "unknown-with-subject", name: "tool" },
      { subject: { type: "command", command: "npm test", cwd } }
    ),
    rawOutput: ask({
      toolCallId: "output",
      title: "Run run_command?",
      rawOutput: { commandLine: "echo ignored > protected.txt" }
    }),
    allowedOutput: ask({
      toolCallId: "output-ok",
      title: "Run run_command?",
      rawOutput: { commandLine: "npm test" }
    }),
    unresolvedCommand: shell("truncated", "npm test\n\n[Command truncated]"),
    normal: patch("ok", "src/test.txt"),
    blocked: patch("write", "protected.txt"),
    alias: patch("alias", "linked"),
    moved: patch("move", "file", {
      kind: "move",
      locations: [{ path: "file" }, { path: protectedFile }]
    }),
    diff: patch("diff", "file", { content: [{ type: "diff", path: protectedFile }] }),
    invalid: patch("bad", "file:///%zz"),
    empty: patch("missing", undefined),
    outside: patch("outside", join(home, "outside.txt")),
    bash: shell("run", "npm test"),
    kill: shell("kill", "pkill -9 fixture"),
    redirected: shell("redirect", "echo text > protected.txt", pathToFileURL(cwd).href),
    other: shell("other", "echo text > elsewhere", home),
    dynamic: shell("dynamic", 'cd "$OUTSIDE" && echo x > x'),
    child: patch(randomUUID() + ":inside", "protected.txt"),
    question: ask({ toolCallId: "interaction_42", title: "Question" }),
    wrong: ask({ toolCallId: "other", title: "Run read_file?" }, { sessionId: "foreign" }),
    always: ask(
      { toolCallId: "once", title: "Run read_file?" },
      { options: [{ kind: "allow_always", optionId: "bad" }] }
    ),
    fs: (await request("fs/read_text_file", { sessionId, path: "not-served" })).error.code,
    cmd: (await request("terminal/create", { sessionId, command: "not-served" })).error.code
  };
  const results = await Promise.all(
    Object.entries(cases).map(async ([name, promise]) => [name, await promise])
  );
  log("permissions", Object.fromEntries(results));
  for (const toolCallId of ids) update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
}
function openFiles() {
  const file = join(config, "mcp_config.json");
  const servers = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).mcpServers : {};
  const inherited = !!servers.personal;
  if (servers.formicand) {
    const { serverUrl, headers, timeoutSeconds } = servers.formicand;
    service = {
      url: serverUrl,
      headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      timeoutSeconds
    };
  }
  const skills = existsSync(join(config, "skills.json"))
    ? JSON.parse(readFileSync(join(config, "skills.json"), "utf8"))
    : undefined;
  mkdirSync(config, { recursive: true });
  // agy mutates these even for an empty session. A shared directory or lock
  // will break discovery, a second concurrent process or the byte snapshot.
  for (const file of ["settings.lock", "config.json", "mcp_config.json", ".migrated"]) {
    writeFileSync(join(config, file), "generated " + process.pid, {
      flag: file === "settings.lock" ? "wx" : "w"
    });
  }
  for (const name of ["conversations", "brain", "implicit", "media_cas", "daemon", "cache", "builtin"])
    mkdirSync(join(app, name), { recursive: true });
  for (const name of [
    "installation_id",
    "jetski_state.pbtxt",
    "conversation_summaries.db",
    "cache/onboarding.json"
  ])
    writeFileSync(join(app, name), "generated");
  writeFileSync(nativeLog, "start\n");
  return { inherited, skills };
}
function authMode() {
  const token = join(app, "antigravity-oauth-token");
  if (process.env.AGY_UNIFIED_LOGIN !== "false" && existsSync(token + "-unified-session"))
    return existsSync(token + "-unified") ? "unified" : "missing";
  if (process.env.AGY_ACP_FORCE_FILE_STORAGE)
    return existsSync(join(app, "acp_token.json")) ? "legacy-acp" : "missing";
  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || process.env.SSH_CONNECTION)
    return existsSync(token) ? "file" : "missing";
  return "keyring";
}
const legacyReplay = () => {
  message("Old replay must stay hidden.");
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "old thought" } });
  running("old-tool", "Running run_command", { CommandLine: "old cmd" });
  done("old-tool", "prior output");
  usage();
};
async function openSession(method, p, ok, fail) {
  const login = authMode();
  const settings = openFiles();
  log("open", { agent, profile, login, method, ...settings });
  if (login === "missing" || flag("login") || (agent && flag("expired")))
    return fail(-32000, "Authentication required");
  sessionId = p.sessionId ?? randomUUID();
  const marker = join(app, "implicit", sessionId + ".pb");
  if (method !== "session/new" && (!existsSync(marker) || flag("lost")))
    return fail(-32001, "session not found");
  writeFileSync(marker, "native state");
  if (p.mcpServers.some((s) => s.name === "formicand")) throw Error("duplicate MCP service");
  if (service) {
    const leaked = Object.keys(process.env).filter((k) =>
      /^(FORMICAND_|PI_|NODE_OPTIONS|CLAUDE|ELECTRON_|CODEX_THREAD|AGY_PARENT|GOOGLE_APPLICATION)|(?:KEY|TOKEN|SECRET|ACCESS_KEY_ID)$/.test(
        k
      )
    );
    const build = ["JAVA_HOME", "GOPATH", "ANDROID_HOME", "NVM_DIR", "SSH_AUTH_SOCK", "GIT_TRACE_SETUP"].map(
      (k) => process.env[k]
    );
    log("run", {
      sessionId,
      method,
      cwd: p.cwd,
      home,
      args,
      profile,
      leaked,
      build,
      login,
      data: realpathSync(join(app, "implicit")),
      system: p._meta?.antigravity?.systemPrompt?.append,
      eager: p._meta?.antigravity?.eagerMcpServers,
      timeout: service.timeoutSeconds,
      servers: ["formicand", ...p.mcpServers.map((s) => s.name)],
      http: p.mcpServers.some((s) => s.headers?.some((h) => h.value === "Bearer fixture-http-secret")),
      stdio: p.mcpServers.some((s) => s.env?.some((h) => h.value === "fixture-stdio-secret"))
    });
    if (!flag("no-tools")) {
      const list = await mcp("tools/list");
      log("list", { names: list.tools.map((t) => t.name), denied: await mcp("tools/list", {}, false) });
    }
  }
  if (method === "session/load") legacyReplay();
  const ready = () => {
    commands = true;
    update({ sessionUpdate: "available_commands_update", availableCommands: [] });
  };
  if (flag("early-commands")) ready();
  ok({
    ...(method === "session/new" ? { sessionId } : flag("switched") ? { sessionId: randomUUID() } : {}),
    configOptions: options(),
    ...(!agent || !flag("omit-mode")
      ? { modes: { currentModeId: mode, availableModes: [{ id: "default", name: "Default" }] } }
      : {})
  });
  if (!commands) {
    await delay(95);
    if (method === "session/load") legacyReplay();
    if (agent && flag("no-commands")) return;
    ready();
  }
  usage();
  if (method === "session/load" && flag("legacy-load")) {
    await delay(80);
    legacyReplay();
  }
}

async function stream() {
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking paths." } });
  for (const text of "Initial response is ready.") message(text);
  running("s", "Run run_command?", { CommandLine: "npm test" }, { kind: "execute" });
  update({ sessionUpdate: "tool_call_update", toolCallId: "s", rawOutput: { output: "working" } });
  log("streaming");
  await wait("finish");
  done("s", { combined_output: "tests failed", exit_code: 2 });
  done("s", "duplicate result");
  running("s", "Running run_command", { CommandLine: "late duplicate" });
  const path = join(process.cwd(), "A B.ts");
  running("r", "Running read_file", { AbsolutePath: pathToFileURL(path).href, StartLine: 3, EndLine: 6 });
  done("r", "read result");
  running("e", "Run edit_file?", { TargetFile: path });
  done("e", "updated");
  running("w", "Run write_file", { Path: path, Content: "contents" });
  done("w", "saved");
  for (const [id, name, input] of [
    ["l", "list_dir", { DirectoryPath: "src" }],
    ["g", "grep_search", { Query: "a" }],
    ["f", "find_by_name", { Pattern: "*.ts" }],
    ["q", "search_web", { query: "x" }],
    ["v", "read_url_content", { Url: "https://example.invalid" }],
    ["m", "call_mcp_tool", { ServerName: "formicand", ToolName: "load_skill", Arguments: { name: "docs" } }],
    ["d", "mcp_formicand_browse_workspace", { mode: "tree", toolSummary: "extra" }],
    ["z", "custom_tool", {}]
  ]) {
    running(id, "Run " + name + "?", input);
    done(id, "ok");
  }
  running(randomUUID() + ":child", "Run read_file", { Path: "relayed" });
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign" } }, "foreign");
  for (const text of "All checked.") message(text);
  usage();
}
async function background(task, ok) {
  const id = "bg";
  running(id, "Run run_command", { CommandLine: "npm test" }, { kind: "execute" });
  message("Provisional only.");
  usage();
  if (task === "background-burst") {
    process.stdout.cork();
    ok({ stopReason: "end_turn" });
    done(id, { output: "passed", exit_code: 0 });
    message("Build");
    process.stdout.uncork();
    await delay(180);
    message(" finished.");
    return usage();
  }
  ok({ stopReason: "end_turn" });
  log("waiting");
  await wait("finish");
  done(id, { output: "passed", exit_code: 0 });
  usage();
  log("tool-exited");
  await wait("reply");
  message("Build finished.");
  usage();
}

function savedStep(type, text) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(join(app, "conversations", sessionId + ".db"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)"
  );
  db.prepare("INSERT INTO steps(step_type,status,step_format,step_payload) VALUES(?,3,0,?)").run(
    type,
    Buffer.from(text)
  );
  db.close();
}
async function nativeBackground(task, ok) {
  const brain = join(app, "brain");
  const generated = (id) => join(brain, id, ".system_generated");
  const dir = generated(sessionId);
  const write = (id, name, item) => {
    const file = join(generated(id), name);
    mkdirSync(require("node:path").dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(item));
  };
  const transcript = (step) => {
    mkdirSync(join(dir, "logs"), { recursive: true });
    appendFileSync(join(dir, "logs", "transcript.jsonl"), JSON.stringify(step) + "\n");
  };
  const child = randomUUID(),
    nested = randomUUID();
  const start = (id, worker) =>
    write(id, "subagents/" + worker + ".json", { conversationId: worker, state: "SUBAGENT_STATE_ALIVE" });
  const report = (id, worker) =>
    write(id, "messages/idle.json", {
      sender: "system",
      sourceMetadata: { conversationId: worker },
      content: "Subagent " + worker + " has gone idle."
    });
  const swarm = (mode) =>
    write(sessionId, "swarm/members.json", {
      members: { builder: { conversation_id: child, wake_mode: mode, phase: "RUNNING" } }
    });
  let decision;
  if (task === "permission" || task === "granted") {
    // One batch while the decision is outstanding, or a pending tool
    // explicitly confirmed by agy after Formicand has already answered.
    if (task === "permission") process.stdout.cork();
    decision = permission({
      toolCallId: "late",
      title: "Running run_command",
      status: task === "granted" ? "pending" : undefined,
      rawInput: { CommandLine: "npm test" }
    });
    if (task === "granted") await decision;
  } else if (task === "planner") {
    // DONE planner (field 20) with a tool call (field 7), before the
    // corresponding tool_call notification reaches the client.
    savedStep(15, [0xa2, 0x01, 0x02, 0x3a, 0]);
  } else if (task === "urgent") {
    write(sessionId, "messages/report.json", {
      id: "report",
      sender: "system",
      priority: "MESSAGE_PRIORITY_HIGH",
      content: "continue"
    });
  } else if (task === "worker-list" || task === "worker-record") {
    running("launch", task === "worker-list" ? "Run start_subagent?" : "Running swarm", { Action: "add" });
    done(
      "launch",
      task === "worker-list"
        ? "Created At: yesterday\nCreated the following subagent:\n" +
            JSON.stringify({ conversationId: child }) +
            "\nReport pending"
        : { conversation_id: child }
    );
  } else if (task === "native-task") {
    running("build", "Run run_command", { CommandLine: "npm test" });
    const content = "Tool is running as a background task with task id: build";
    done("build", content);
    transcript({ type: "RUN_COMMAND", status: "RUNNING", content });
    transcript({
      type: "SYSTEM_MESSAGE",
      content: '[Message] sender=other content=Task id "build" finished with result:'
    });
  } else {
    running(
      "worker",
      task === "swarm" ? "Run swarm" : "Run invoke_subagent?",
      task === "swarm" ? { Action: "add" } : { Role: "worker" }
    );
    start(sessionId, child);
    if (task === "swarm") swarm("working");
    if (task === "nested") {
      start(child, nested);
      report(sessionId, child);
    }
    done("worker", "Created the following subagent:\n" + JSON.stringify({ conversationId: child }));
  }
  message("Provisional.");
  usage();
  if (task === "worker") {
    transcript({ type: "PLANNER_RESPONSE", status: "DONE", content: "Provisional." });
    savedStep(15, [0xa2, 0x01, 0x00]);
  }
  ok({ stopReason: "end_turn" });
  if (task === "permission") process.stdout.uncork();
  if (task === "worker") {
    message("Still waiting for the worker.");
    usage();
  }
  log("waiting");
  await wait("finish");
  if (task === "planner" || decision) {
    if (decision && (await decision) !== "choice-2") throw Error("Permission lost");
    running("late", "Run run_command", { CommandLine: "npm test" });
    done("late", "passed");
    savedStep(23, "tool result");
  } else if (task === "native-task")
    transcript({
      type: "SYSTEM_MESSAGE",
      content: '[Message] sender=build content=Task id "build" finished with result:'
    });
  else if (task === "urgent") write(sessionId, "messages/read.json", { report: true });
  else if (task === "worker-list" || task === "worker-record") {
    running("check", "Running manage_subagents", { Action: "list" });
    done(
      "check",
      "You have 1 active subagent(s):\n" + JSON.stringify([{ conversationId: child, state: "idle" }])
    );
  } else if (task === "swarm") swarm("mentions");
  else if (task === "nested") report(child, nested);
  else report(sessionId, child);
  log("reported");
  await wait("reply");
  transcript({ type: "PLANNER_RESPONSE", status: "DONE", content: "Worker finished." });
  message("Worker finished.");
  usage();
}
async function special(task, ok, fail, complete) {
  if (task === "warning-progress" || task === "warning-thinking") {
    const write =
      task === "warning-progress"
        ? message
        : (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
    for (const text of [
      "⚠",
      "️ 注意保留文件。\n",
      "Next step.\n",
      "~~~\n⚠ NOT_FOUND (code 404): example\n",
      "~~~\n",
      "Still working."
    ])
      write(text);
    log("streaming");
    await wait("finish");
    return complete("Done.");
  }
  if (
    [
      "warning-tail",
      "warning-old-tail",
      "warning-adjacent",
      "warning-after-advice",
      "warning-blank"
    ].includes(task)
  ) {
    message(task === "warning-adjacent" ? "Started." : "Started.\r\n");
    if (task === "warning-after-advice") message("⚠ Keep a backup.\nMore details.\n");
    for (const text of task === "warning-old-tail" || task === "warning-adjacent"
      ? ["⚠", "️\r\n", "agent executor ", "error: connection reset "]
      : ["⚠", " NOT_FO", "UND (code 404): "])
      message(text);
    await delay(130);
    return complete("fixture-raw-response" + (task === "warning-blank" ? "\n\n" : ""));
  }
  if (task === "sqlite-loaded") {
    savedStep(23, "tool result");
    return complete("Saved.");
  }
  if (task === "locked-db" || task === "locked-error") {
    const { DatabaseSync } = require("node:sqlite");
    savedStep(23, "initial");
    const db = new DatabaseSync(join(app, "conversations", sessionId + ".db"));
    db.exec("BEGIN EXCLUSIVE");
    if (task === "locked-error")
      db.prepare("INSERT INTO steps(step_type,status,step_format,step_payload) VALUES(17,3,0,?)").run(
        Buffer.from("agent executor error: connection reset fixture-raw-response")
      );
    log("locked");
    complete("Reply while saving.");
    await wait("unlock");
    db.exec("COMMIT");
    db.close();
    log("unlocked");
    return;
  }
  if (task === "long-transcript") {
    const dir = join(app, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const line = (item) => appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify(item) + "\n");
    const id = "builder";
    const content = "Tool is running as a background task with task id: " + id;
    running(id, "Run run_command?", { CommandLine: "npm test" });
    done(id, content);
    line({ type: "RUN_COMMAND", status: "RUNNING", content });
    const transcript = join(dir, "transcript.jsonl");
    appendFileSync(
      transcript,
      JSON.stringify({ type: "READ_FILE", status: "DONE", content: "汉".repeat(3 * 1024 * 1024) })
    );
    complete("Still checking.");
    await wait("append-tail");
    appendFileSync(transcript, "\n");
    line({
      type: "SYSTEM_MESSAGE",
      content: '[Message] sender=builder content=Task id "builder" finished with result:'
    });
    line({ type: "PLANNER_RESPONSE", status: "DONE", content: "All done." });
    return;
  }
  const stale = { quotaResetTimeStamp: "2033-05-18T03:33:20Z", limit: { reason: "QUOTA_EXHAUSTED" } };
  if (task === "quota") return fail(-32603, "RESOURCE_EXHAUSTED", { reason: "QUOTA_EXHAUSTED", ...stale });
  if (task === "refusal")
    return ok({
      stopReason: "refusal",
      _meta: { antigravity: { quotaResetTimeStamp: "2033-05-18T03:33:20Z" } }
    });
  if (task === "quota-warning")
    return complete(
      "⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded. Resets in 4m42s fixture-raw-response\n"
    );
  if (task === "native-quota") {
    savedStep(
      17,
      "Error 429, Message: Limit, Status: RESOURCE_EXHAUSTED, Details: [map[reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2033-05-18T03:33:20Z]] fixture-raw-response"
    );
    return complete("Temporary reply");
  }
  if (task === "native-network") {
    savedStep(17, "agent executor error: connection reset fixture-raw-response");
    return complete("Temporary reply", { _meta: stale });
  }
  if (task === "warning") {
    message("Attempted the build.\n");
    for (const ch of "⚠️ NOT_FOUND (code 404): ") message(ch);
    await delay(150);
    return complete("fixture-raw-response\n");
  }
  if (task === "legacy-warning") {
    message("⚠\n");
    return complete("agent executor error: network connection reset fixture-raw-response");
  }
  if (task === "quoted-block")
    return complete("Here is the error:\n~~~\n⚠ NOT_FOUND (code 404): example\n~~~\nRoot cause is fixed.");
  if (task === "warning-refusal")
    return complete("⚠ INTERNAL (code 500): network connection reset fixture-raw-response", {
      stopReason: "refusal",
      _meta: stale
    });
  if (task === "quota-delay")
    return fail(-32603, "Quota exhausted for test model.", {
      details: [
        { retryDelay: "3s" },
        { metadata: { quotaResetDelay: "1h20m", quotaResetTimeStamp: "soon" }, reason: "QUOTA_EXHAUSTED" }
      ]
    });
  if (task === "invalid-history")
    return fail(-32603, "messages.2.content.0.thinking.signature: Field required fixture-raw-response");
  if (task === "denied-account")
    return fail(-32603, "PERMISSION_DENIED", { reason: "VALIDATION_REQUIRED", ...stale });
  if (task === "code-only") return fail(503, "fixture-raw-response", stale);
  if (task === "request-eof")
    return fail(-32603, 'API error (attempt 1): request failed: Post "fixture-raw-response": EOF');
  if (task === "quoted")
    return complete(
      "The example contains ⚠ NOT_FOUND (code 404): example\n⚠ Back up your files before editing."
    );
  if (task === "retry") {
    for (let i = 1; i <= 4; i++) {
      process.stderr.write("Retrying after model at capacity fixture-raw-response\n");
      update({
        sessionUpdate: "retry_update",
        error: { code: "serverOverloaded", details: "fixture-raw-response" }
      });
    }
    await delay(120);
    appendFileSync(nativeLog, "Retrying after network connection reset fixture-raw-response\n");
    await delay(180);
    for (const ch of "API error (attempt 2): 429 too many requests fixture-raw-response\n") message(ch);
    await delay(120);
    return complete();
  }
  if (task === "retry-events") {
    for (let i = 0; i < 3; i++) {
      for (const text of ["API err", "or (attempt 2): stream idle timeout fixture-raw-response\n"])
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
      update({
        sessionUpdate: "error",
        willRetry: true,
        error: { message: "model at capacity fixture-raw-response" }
      });
    }
    await delay(200);
    return complete();
  }
  if (task === "crash") process.exit(31);
  if (task === "signal-exit") process.kill(process.pid, "SIGKILL");
  if (task === "late-stderr") {
    process.stdout.end();
    await delay(25);
    process.stderr.write("database or disk is full fixture-raw-response\n", () => process.exit(2));
    return;
  }
  if (task === "disk-full") {
    appendFileSync(
      nativeLog,
      "E0101 09:00:00.999 server.go:123] append: no space left on device\nSIGABRT: abort\nfixture-raw-response"
    );
    process.exit(2);
  }
  if (task === "stale-exit") {
    process.stderr.write("quota exceeded fixture-raw-response\n", () => process.exit(30));
    return;
  }
  if (task === "rejected")
    return ok({ stopReason: "refusal", error: { message: "network connection reset" }, _meta: stale });
  if (task === "changed")
    update({
      sessionUpdate: "config_option_update",
      configOptions: [select("model", "flash", ["flash", "pro"])]
    });
  if (task === "no-stop") return ok({});
  if (task === "no-usage") return complete("No counts.", { usage: undefined });
  if (task === "turn-usage") {
    update({
      sessionUpdate: "usage_update",
      used: 4000,
      size: 9000,
      _meta: { antigravity: { turnUsage: { inputTokens: 3, outputTokens: 5, cachedReadTokens: 6 } } }
    });
    return complete("Reported.", { usage: undefined });
  }
  if (task === "detached") {
    running("d", "Run run_command", { IsDaemon: true, CommandLine: "npm run dev" });
    running("c", "Run schedule", { CronExpression: "*/15 * * * *" });
    return complete();
  }
  const errors = {
    network: "network connection reset",
    rate: "429 RESOURCE_EXHAUSTED",
    busy: "model at capacity",
    expired: "unauthenticated",
    model: "model not found",
    context: "context window exceeded",
    other: "unexpected failure"
  };
  if (Object.hasOwn(errors, task)) {
    update({ sessionUpdate: "usage_update", used: 5000, size: 5000, _meta: { antigravity: stale } });
    return fail(
      -32603,
      errors[task] + " " + service.headers[0].value + " Task from Maestro: sensitive",
      stale
    );
  }
  return complete();
}
async function prompt(p, id, ok, fail) {
  const text = p.prompt[0].text;
  const task = text.split("Task from Maestro: ")[1]?.split("\n")[0] ?? "continuation";
  log("prompt", { model, effort, mode, commands, sessionId, text, overlap: !!current });
  current = { id, task };
  const complete = (reply = "Completed the assigned work.", result = {}) => {
    current = undefined;
    if (reply) message(reply);
    ok({ stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 }, ...result });
  };
  count++;
  if (
    (count === 1 &&
      ((task.startsWith("native-") && !["native-quota", "native-network", "native-task"].includes(task)) ||
        task.startsWith("broken-") ||
        ["lost-hook-reply", "review", "read-only"].includes(task))) ||
    flag("repeat-denials") ||
    flag("review-recovery")
  ) {
    if (task === "broken-batch") message("I will try these changes.");
    return require("./antigravity-native.cjs")({
      app,
      config,
      home,
      sessionId,
      service,
      full: args.includes("--dangerously-skip-permissions"),
      onCancel(callback) {
        current.onCancel = callback;
      },
      log,
      wait,
      update,
      usage,
      request,
      call,
      complete,
      task: flag("repeat-denials")
        ? "broken-repeat"
        : flag("review-recovery")
          ? "broken-review-recovery"
          : task,
      number: count,
      mode
    });
  }
  if (count > 1) {
    if (flag("wait-accept")) {
      log("steering", { text });
      await wait("accept");
    }
    if (flag("reject-next")) return fail(-32602, "invalid parameters");
    return complete("Continued the task.");
  }
  if (flag("legacy-load")) await delay(300);
  if (task === "block" || task === "ignore-exit") {
    stuck();
    if (task === "block") return;
  }
  if (task === "hold" || task === "pause") {
    log("waiting");
    if (task === "pause") return;
    await wait("finish");
  }
  if (task === "stream") {
    await stream();
    return complete("");
  }
  if (task === "approvals") {
    await approvalFrames();
    return complete("");
  }
  if (task === "background" || task === "background-burst") return background(task, ok);
  if (task.startsWith("tell ")) {
    const peer = await call("send_peer_message", {
      targetCallId: task.slice(5),
      message: "Peer checked parser.ts"
    });
    const browse = await call("browse_workspace", { mode: "tree", depth: 1 });
    log("peer", { peer, browse });
  }
  if (task === "ask")
    log("answer", {
      answer: await call("ask_main", { question: "Which export?", assumption: "Use default." })
    });
  if (task === "ask-budget") {
    const ask = (question, assumption) => call("ask_main", { question, assumption });
    const blank = await ask("  ", "a"),
      missing = await ask("Which?", "\t");
    const answers = await Promise.all([ask("Which file?", "a"), ask("Which path?", "b")]);
    log("budget", { blank, missing, answers });
  }
  if (task === "commit") {
    const git = (...a) => execFileSync("git", a, { encoding: "utf8" });
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture\n\nCo-authored-by: Human <human@example.invalid>\nCo-authored-by: Antigravity <noreply@google.com>"
    );
    log("commit", { message: git("log", "-1", "--format=%B") });
  }
  if (
    [
      "worker",
      "nested",
      "swarm",
      "native-task",
      "urgent",
      "worker-list",
      "worker-record",
      "planner",
      "permission",
      "granted"
    ].includes(task)
  )
    return nativeBackground(task, ok);
  if (task === "example") {
    running("read", "Run read_file?", { Path: "README.md" });
    done("read", "Tool is running as a background task with task id: example");
    return complete();
  }
  return special(task, ok, fail, complete);
}
async function receive({ method, params: p, id, result, error }) {
  if (!method) {
    replies.get(id)?.(result ?? { error });
    replies.delete(id);
    return;
  }
  const ok = (result) => send({ id, result });
  const fail = (code, message, data) =>
    send({ id, error: { code, message: message + " fixture-raw-response", data } });
  if (method === "initialize") {
    log("init", { agent, capabilities: p.clientCapabilities });
    if (agent && flag("broken-init")) {
      stuck();
      return ok({});
    }
    if (agent && flag("hang-init")) return stuck();
    if (agent && flag("garbled")) {
      stuck();
      return process.stdout.write("invalid frame\n");
    }
    return ok({
      agentInfo: { name: "Antigravity ACP Server", version: agent && flag("downgrade") ? "1.5.0" : version },
      protocolVersion: 1,
      agentCapabilities: caps
    });
  }
  if (["session/new", "session/load", "session/resume"].includes(method))
    return openSession(method, p, ok, fail);
  if (method === "session/set_mode") {
    if (!flag("ignore-mode")) mode = p.modeId;
    ok({});
    await delay(130);
    update({ sessionUpdate: "current_mode_update", currentModeId: mode });
    log("mode", { mode });
    return;
  }
  if (method === "session/set_config_option") {
    log("config", { id: p.configId, value: p.value, agent });
    if (!agent || !flag("ignore-" + p.configId)) {
      if (p.configId === "model") {
        model = p.value;
        effort = "low";
      }
      if (p.configId === "mode") mode = p.value;
      if (p.configId === "thought_level") effort = p.value;
    }
    return ok({ configOptions: options() });
  }
  if (method === "session/prompt") return prompt(p, id, ok, fail);
  if (method === "session/cancel") {
    log("interrupted", { sessionId: p.sessionId });
    current?.onCancel?.();
    if (current && current.task !== "block") send({ id: current.id, result: { stopReason: "cancelled" } });
    current = undefined;
    return;
  }
  if (method === "session/close") return ok({});
  throw Error("Unknown method");
}
createInterface({ input: process.stdin }).on("line", (line) =>
  receive(JSON.parse(line)).catch((e) => {
    log("error", { name: e.name, code: e.code });
    process.exit(7);
  })
);
