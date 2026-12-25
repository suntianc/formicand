// Wire peer for @anthropic-ai/claude-agent-sdk. No model requests or saved CLI credentials.
const { appendFileSync, existsSync, writeFileSync, symlinkSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");
const home = process.env.HOME;
const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1);
const record = (kind, data = {}) =>
  appendFileSync(join(home, "calls.jsonl"), JSON.stringify({ kind, pid: process.pid, ...data }) + "\n");
const version = "2.1.354";
if (args[0] === "--version") {
  record("version");
  console.log("claude " + version);
  return;
}
const session_id = option("--resume") || randomUUID();
const send = (msg) => process.stdout.write(JSON.stringify({ uuid: randomUUID(), session_id, ...msg }) + "\n");
function sessionState(state) {
  if (process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === "1")
    send({ type: "system", subtype: "session_state_changed", state });
}
const promptMode = args.includes("--include-partial-messages");
const usage = {
  input_tokens: 8,
  output_tokens: 5,
  cache_read_input_tokens: 7,
  cache_creation_input_tokens: 4
};
function result(text, uuid, facts = {}) {
  send({
    type: "assistant",
    message: {
      id: randomUUID(),
      role: "assistant",
      content: [{ type: "text", text }],
      usage,
      stop_reason: "end_turn"
    },
    parent_tool_use_id: null,
    user_message_uuid: uuid
  });
  send({
    type: "result",
    subtype: "success",
    result: text,
    usage,
    is_error: false,
    num_turns: 1,
    stop_reason: "end_turn",
    user_message_uuid: uuid,
    ...facts
  });
}
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const flag = (name) => existsSync(join(home, name));
async function wait(name) {
  while (!flag(name)) await delay(25);
}
let init;
const control = new Map();
function request(payload) {
  const request_id = randomUUID();
  return new Promise((resolve, reject) => {
    control.set(request_id, { resolve, reject });
    send({ type: "control_request", request_id, request: payload });
  });
}
function hook(tool_name, tool_input, tool_use_id = randomUUID()) {
  const input = {
    hook_event_name: "PreToolUse",
    session_id,
    tool_use_id,
    tool_name,
    tool_input,
    cwd: process.cwd(),
    transcript_path: ""
  };
  return request({
    subtype: "hook_callback",
    callback_id: init.hooks.PreToolUse[0].hookCallbackIds[0],
    tool_use_id,
    input
  });
}
function check(tool_name, input, tool_use_id = randomUUID()) {
  return request({ subtype: "can_use_tool", tool_name, input, tool_use_id });
}
async function mcp(method, params = {}, auth = true) {
  const server = init.mcpServers.formicand;
  const res = await fetch(server.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(auth ? server.headers : {})
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!auth) return res.status;
  const data = await res.json();
  if (!res.ok || !data.result) throw new Error(JSON.stringify(data.error) ?? String(res.status));
  return data.result;
}
const call = (name, args) => mcp("tools/call", { name, arguments: args });
function stuck() {
  process.on("SIGTERM", () => {});
  const command = ["-e", 'process.on("SIGTERM",()=>{});setTimeout(()=>process.exit(8),12000)'];
  const child = spawn(process.execPath, command, { stdio: "ignore" });
  const detached = spawn(process.execPath, command, { stdio: "ignore", detached: true });
  setTimeout(() => process.exit(8), 12000);
  record("stuck", { child: child.pid, detached: detached.pid });
}
async function handle(msg) {
  if (msg.type === "control_response") {
    const { request_id, subtype, response, error } = msg.response;
    const pending = control.get(request_id);
    control.delete(request_id);
    if (subtype === "success") pending?.resolve(response);
    else pending?.reject(new Error(error));
    return;
  }
  if (msg.type === "control_request") {
    const { request, request_id } = msg;
    const success = (response) =>
      send({ type: "control_response", response: { subtype: "success", request_id, response } });
    if (request.subtype === "initialize") {
      init = request;
      const servers = request.mcpServers ?? {};
      const settings =
        option("--settings") ?? (args.includes("--settings") && args[args.indexOf("--settings") + 1]);
      record(promptMode ? "run" : "probe", {
        args,
        attribution: (request.settings ?? (settings && JSON.parse(settings)))?.attribution,
        session_id,
        cwd: process.cwd(),
        home,
        entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
        leaked: Object.keys(process.env).filter((name) =>
          /^(FORMICAND_|PI_|ELECTRON_|NODE_OPTIONS|CLAUDECODE|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_MESSAGING_TOKEN|CODEX_THREAD_ID|ANTHROPIC_AUTH_TOKEN|AWS_ACCESS_KEY_ID)|_(?:API_)?KEY$/i.test(
            name
          )
        ),
        build: ["JAVA_HOME", "GOPATH", "ANDROID_HOME", "NVM_DIR", "SSH_AUTH_SOCK", "GIT_TRACE_SETUP"].map(
          (name) => process.env[name]
        ),
        system: request.appendSystemPrompt,
        tools: option("--tools")?.split(","),
        servers: Object.keys(servers),
        timeout: servers.formicand?.timeout,
        secrets: [
          servers.remote?.headers?.Authorization === "Bearer fixture-http-secret",
          servers.compiler?.env?.SVC_KEY === "fixture-stdio-secret"
        ],
        path: process.env.PATH,
        proxy: process.env.HTTP_PROXY === "http://127.0.0.1:1",
        bypass: process.env.NO_PROXY?.split(",").filter((entry) =>
          ["fixture.invalid", "127.0.0.1", "localhost", "::1"].includes(entry)
        ),
        strict: args.includes("--strict-mcp-config")
      });
      if (!promptMode && flag("no-probe")) return;
      return success({
        commands: [],
        agents: [],
        models: [
          { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["medium", "high", "max"] }
        ],
        account: flag("logged-out")
          ? {}
          : flag("no-plan")
            ? { tokenSource: "claude.ai" }
            : { subscriptionType: "max", tokenSource: "claude.ai" },
        mcp_servers_applied: flag("omit-mcp") ? undefined : !flag("reject-mcp")
      });
    }
    if (request.subtype === "get_usage")
      return success({
        rate_limits_available: true,
        rate_limits: { five_hour: { utilization: flag("exhausted") ? 100 : 5, resets_at: 2000000000 } }
      });
    return success({});
  }
  if (msg.type !== "user") return;
  const text = msg.message.content;
  record("prompt", { text, uuid: msg.uuid });
  if (!text.startsWith("Task from Maestro:")) {
    record("steering", { text });
    await wait("accept");
    send({ ...msg, isReplay: true });
    if (flag("early-replay")) {
      record("replayed");
      await wait("answer");
    }
    result("Used Maestro guidance.", msg.uuid);
    return;
  }
  const mode = text.split("Task from Maestro: ")[1]?.split("\n")[0];
  send({ type: "system", subtype: "init", claude_code_version: version, model: "sonnet" });
  if (mode === "steer" || mode === "hold") {
    record("waiting");
    await wait("finish");
    result("Initial work.", msg.uuid);
    return;
  }
  if (mode === "block" || mode === "ignore-exit") {
    stuck();
    if (mode === "block") return;
  }
  if (mode === "crash") process.exit(17);
  if (mode === "usage") {
    // SDK result.usage is per turn and includes the final output added after
    // assistant content blocks. total_cost_usd covers the entire query.
    result("Completed with a usage report.", msg.uuid, {
      usage: { ...usage, output_tokens: 41 },
      total_cost_usd: 0.09
    });
    return;
  }
  if (mode.startsWith("tell ")) {
    const peer = await call("send_peer_message", {
      targetCallId: mode.slice(5),
      message: "Peer checked parser.ts"
    });
    const browse = await call("browse_workspace", { mode: "tree", depth: 1 });
    record("peer", { peer, browse });
  }
  if (mode === "quota") {
    send({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 2000000000 }
    });
    return;
  }
  if (mode.startsWith("overage-")) {
    const limit = { status: "rejected", rateLimitType: "five_hour", resetsAt: 2000000000 };
    if (mode === "overage-network") {
      send({ type: "rate_limit_event", rate_limit_info: { ...limit, isUsingOverage: true } });
      send({
        type: "assistant",
        error: "unknown",
        message: { role: "assistant", content: [{ type: "text", text: "connection reset" }] }
      });
    } else if (mode === "overage-server") {
      send({ type: "rate_limit_event", rate_limit_info: { ...limit, overageStatus: "allowed" } });
      send({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
      send({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["overloaded"] });
    } else {
      send({
        type: "assistant",
        error: "max_output_tokens",
        rate_limit_info: { ...limit, overageInUse: true },
        message: { role: "assistant", content: [] }
      });
    }
    return;
  }
  if (mode === "quota-assistant") {
    send({
      type: "assistant",
      error: "rate_limit",
      api_error_params: { resets_at: 2000000000, rate_limit_type: "seven_day_sonnet" },
      message: { role: "assistant", content: [] }
    });
    return;
  }
  if (mode === "quota-retry") {
    send({
      type: "system",
      subtype: "api_retry",
      error: "rate_limit",
      usage_limit: { resets_at: 2000000000, rate_limit_type: "seven_day" }
    });
    return;
  }
  if (mode.startsWith("error-")) {
    send({
      type: "assistant",
      error: mode.slice(6),
      message: {
        role: "assistant",
        content: [{ type: "text", text: mode.slice(6) + " fixture-error-secret" }]
      }
    });
    return;
  }
  if (mode === "foreground" || mode === "watchers") {
    sessionState("running");
    if (mode === "watchers") {
      // The full inventory can reclassify a previously announced task as ambient.
      send({ type: "system", subtype: "task_started", task_id: "watch", is_backgrounded: true });
      send({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "watch", ambient: true }]
      });
      send({ type: "system", subtype: "task_started", task_id: "live", ambient: true });
      send({ type: "system", subtype: "task_started", task_id: "hidden", skip_transcript: true });
      send({ type: "system", subtype: "task_updated", task_id: "hidden", patch: { is_backgrounded: true } });
      for (const reason of ["worker_restart", "unfinished_at_resume"])
        send({ type: "system", subtype: "task_notification", task_id: reason, status: "stopped", reason });
      send({
        type: "system",
        subtype: "task_notification",
        task_id: "old",
        status: "completed",
        ambient: true
      });
    }
    result("Foreground complete.", msg.uuid);
    // No idle event. Any extra read after this ordinary result would consume the next turn.
    result("Unrelated later turn.", randomUUID());
    return;
  }
  if (mode.startsWith("background")) {
    if (mode === "background" || mode === "background-idle") sessionState("running");
    send({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "bg", task_type: "local_bash" },
        { task_id: "watch", ambient: true }
      ]
    });
    const noFollowUp = mode === "background-silent" || mode === "background-idle";
    result(noFollowUp ? "Build dispatched." : "Waiting for build.", msg.uuid);
    record("background");
    await wait("finish");
    if (noFollowUp) {
      send({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "watch", ambient: true }]
      });
      if (mode === "background-idle") {
        sessionState("idle");
        result("Unrelated later turn.", randomUUID());
      } else {
        // An unrelated watcher keeps reporting even after the last real task exits.
        const watch = () => send({ type: "system", subtype: "task_progress", task_id: "watch" });
        setInterval(watch, 500).unref();
      }
      return;
    }
    send({ type: "system", subtype: "task_notification", task_id: "bg", status: "completed" });
    if (mode === "background") {
      send({ type: "system", subtype: "init", claude_code_version: version, model: "sonnet" });
      send({ type: "system", subtype: "status", status: "requesting" });
      sessionState("running");
    }
    if (mode === "background-requesting") {
      send({ type: "system", subtype: "status", status: "requesting" });
      await delay(5500);
    } else await delay(450);
    result("Build finished.", msg.uuid);
    if (mode === "background") {
      await wait("idle");
      sessionState("idle");
    }
    return;
  }
  if (mode === "stream") {
    const id = randomUUID();
    for (const text of "Streaming progress") {
      send({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        user_message_uuid: msg.uuid
      });
    }
    record("stream");
    await wait("finish");
    for (const part of [
      { type: "text", text: "Streaming progress" },
      { type: "tool_use", id: "inspect", name: "Read", input: { file_path: "AGENTS.md" } }
    ])
      send({
        type: "assistant",
        message: { role: "assistant", id, content: [part], usage },
        parent_tool_use_id: null
      });
    for (let elapsed_time_seconds = 1; elapsed_time_seconds <= 10; elapsed_time_seconds++)
      send({ type: "tool_progress", tool_name: "Read", tool_use_id: "inspect", elapsed_time_seconds });
    send({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "inspect", content: "fixture data" }]
      }
    });
  }
  if (mode === "guards") {
    const target = join(home, "project", "file.txt");
    if (!existsSync(join(process.cwd(), "alias.txt"))) symlinkSync(target, join(process.cwd(), "alias.txt"));
    const original = await hook("Write", { file_path: target });
    const link = { file_path: join(process.cwd(), "alias.txt") };
    const linked = await hook("Write", link, "alias");
    const confirmed = await check("Write", link, "alias");
    const own = await check("Edit", { file_path: join(process.cwd(), "own.txt") });
    record("guards", { original, linked, confirmed, own });
  }
  if (mode === "full") {
    const write = await hook("Write", { file_path: "protected.txt", content: "ignored" });
    const plan = await hook("EnterPlanMode", {});
    const subagent = await hook("Agent", {});
    record("full", { write, plan, subagent });
  }
  if (mode === "protect") {
    const file = { file_path: join(process.cwd(), "protected.txt"), content: "changed" };
    const blocked = await hook("Write", file, "preapproved");
    if (blocked.hookSpecificOutput?.permissionDecision !== "deny")
      writeFileSync(file.file_path, file.content);
    const shell = await check("Bash", { command: "echo changed > protected.txt" });
    const allowed = await check("Write", { file_path: "allowed.txt", content: "ok" });
    const ask = await hook("AskUserQuestion", {});
    const kill = await hook("Bash", { command: "pkill example" });
    record("decisions", { blocked, shell, allowed, kill, ask });
  }
  if (mode === "pause") {
    record("waiting");
    await wait("next");
    record("before");
    await hook("Read", { file_path: "AGENTS.md" });
    record("after");
  }
  if (mode === "question-budget") {
    const ask = (question, assumption) => call("ask_main", { question, assumption });
    const blankQuestion = await ask("  ", "Keep the export.");
    const blankAssumption = await ask("Which export?", "\t");
    const answers = await Promise.all([ask("Which export?", "Keep it."), ask("Which path?", "Use src.")]);
    record("budget", { blankQuestion, blankAssumption, answers });
  }
  if (["review", "inspect", "skill", "ask", "omit-review", "attachment"].includes(mode)) {
    const denied = await mcp("tools/list", {}, false);
    const names = (await mcp("tools/list")).tools.map((tool) => tool.name);
    record("list", { names, denied });
    if (mode === "review") {
      const edit = await hook("Edit", { file_path: "test.txt" });
      const bash = await check("Bash", { command: "npm test" });
      const invalid = await call("submit_review", { verdict: "changes_requested", findings: [] });
      const review = await call("submit_review", { verdict: "pass", report: "Verified test", findings: [] });
      record("review", { edit, bash, invalid, review });
    }
    if (mode === "ask") {
      const answer = await call("ask_main", {
        question: "Which export?",
        assumption: "Keep current export."
      });
      record("answer", { answer });
    }
    if (mode === "attachment") {
      const id = /Delegated attachment IDs: (upload-[a-f0-9-]+)/.exec(init.appendSystemPrompt)[1];
      const allowed = await call("read_attachment", { id });
      const denied = await call("read_attachment", { id: "upload-" + randomUUID() });
      record("attachment", { allowed, denied });
    }
    if (mode === "skill") {
      const skill = await call("load_skill", { name: "fixture-skill" });
      const unknown = await call("load_skill", { name: "other-skill" });
      record("skill", { skill, unknown });
    }
  }
  result(
    "Completed the assigned work.",
    msg.uuid,
    mode === "stream"
      ? {
          usage: {
            input_tokens: 16,
            output_tokens: 10,
            cache_read_input_tokens: 14,
            cache_creation_input_tokens: 8
          }
        }
      : {}
  );
}
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim())
    handle(JSON.parse(line)).catch((error) => {
      record("error", { error: String(error) });
      process.exit(2);
    });
});
