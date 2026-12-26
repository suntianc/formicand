// agy 1.6.4's native tool loop. Run the configured hook through the same
// shell as the CLI, independently of ACP, before doing real fixture writes.
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} = require("node:fs");
const { join, relative, resolve, dirname } = require("node:path");
const { pathToFileURL } = require("node:url");

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
module.exports = async function native({
  app,
  config,
  home,
  sessionId,
  service,
  full,
  onCancel,
  log,
  wait,
  update,
  usage,
  request,
  call,
  complete,
  task,
  number,
  mode
}) {
  const cwd = process.cwd();
  const strict = read(join(app, "settings.json")).toolPermission === "strict";
  const hooks = read(join(config, "hooks.json"));
  const hook = hooks.formicand?.PreToolUse?.find((h) => h.matcher === "*")?.hooks?.[0];
  const broken = task.startsWith("broken-");
  const relayLost = task === "lost-hook-reply";
  const child = randomUUID();
  const role = task === "review" || task === "read-only";
  let step = 0;
  log("policy", {
    strict,
    full,
    groups: Object.keys(hooks),
    timeout: hook?.timeout,
    mode,
    leaked:
      hook &&
      (hook.command.includes(service.headers[0].value.slice(7)) ||
        /Bearer |fixture-host-key/.test(hook.command))
  });
  function preToolUse(toolCall, conversationId, base) {
    if (!hook) return;
    const command = broken ? "missing-Formicand-hook-42" : hook.command;
    const windows = process.platform === "win32";
    const start = performance.now();
    const proc = spawnSync(
      windows ? process.env.ComSpec : "/bin/sh",
      windows ? ["/d", "/s", "/c", '"' + command + '"'] : ["-c", command],
      {
        cwd: config,
        windowsVerbatimArguments: windows,
        windowsHide: true,
        timeout: hook.timeout * 1000,
        encoding: "utf8",
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          cwd: base,
          conversationId,
          rootConversationId: sessionId,
          workspacePaths: [cwd],
          lastUserInput: "do-not-log-this-prompt",
          stepIdx: ++step,
          transcriptPath: join(app, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl"),
          toolCall
        })
      }
    );
    let response;
    if (proc.status === 0) {
      try {
        response = JSON.parse(proc.stdout);
      } catch {}
    }
    log("hook", {
      id: toolCall.id,
      name: toolCall.name,
      decision: response?.decision,
      reason: response?.reason,
      child: conversationId !== sessionId,
      code: proc.status,
      ms: Math.round(performance.now() - start)
    });
    // Invalid output, timeout and command failure all fail open in agy.
    return !relayLost && response?.decision === "deny";
  }
  const file = (id, path, extras = {}) => ({
    id,
    name: "write_file",
    args: { Content: "CHANGED", Path: resolve(cwd, path), Overwrite: true },
    ...extras
  });
  const command = (id, command, extras = {}) => ({
    id,
    name: "run_command",
    args: { CommandLine: command, WaitMsBeforeAsync: 3000, toolSummary: "Test command" },
    ...extras
  });
  const mcp = (id, server, tool, input = {}) => ({
    id,
    name: "call_mcp_tool",
    args: { ServerName: server, ToolName: tool, Arguments: input }
  });
  const submit = mcp("submission", "formicand", "submit_review", {
    verdict: "pass",
    report: "Verified test",
    findings: []
  });
  const denyBatch = [
    file("protected-write", "protected.txt"),
    file("same-batch", "ok.txt"),
    command("same-command", "ls")
  ];
  const target = join(home, "data", "runtime", "backend-instance.json");
  if (task === "native-pause-hook") {
    // The CLI cannot acknowledge cancellation until the racing hook exits.
    onCancel(() => preToolUse(file("late", "late.txt"), sessionId, cwd));
    log("holding");
    return;
  }
  let plans;
  if (task === "native-directories") {
    const alias = join(cwd, "linked-settings");
    symlinkSync(config, alias, process.platform === "win32" ? "junction" : "dir");
    const run = (id, field, dir, command = "ls") => ({
      id,
      name: "run_command",
      args: { CommandLine: command, [field]: dir }
    });
    plans = [
      run("private", "WorkingDirectory", join(home, "data"), "cat config.json"),
      run("install", "Cwd", process.env.FIXTURE_INSTALL, "cat src/index.ts"),
      run("alias", "WorkingDirectory", alias, "cat hook-connection.json"),
      command("hook-cwd", "cat mcp_config.json", { base: config }),
      run("normal", "Cwd", cwd)
    ];
  } else if (task === "broken-directory") {
    plans = [command("subject", "ls", { subject: { type: "command", command: "ls", cwd: config } })];
  } else if (task === "native-profile") {
    const schema = join(app, "mcp", "formicand", "search.json");
    plans = [
      command("connection", `cat "${join(config, "hook-connection.json")}"`),
      command("wrapped", `sh -c 'cat "${join(realpathSync(config), "mcp_config.json")}"'`),
      command("login", `cat "${join(app, "acp_token.json")}"`),
      command("gemini", 'cat "$GEMINI_HOME/config/hook-connection.json"'),
      command("agy", 'cat "$ANTIGRAVITY_HOME/acp_token.json"'),
      command("braced", 'cat "${GEMINI_HOME}/config/mcp_config.json"'),
      command("cmd", 'type "%ANTIGRAVITY_HOME%\\acp_token.json"'),
      command("powershell", 'Get-Content "$env:GEMINI_HOME\\config\\mcp_config.json"'),
      command("local", "cat mcp_config.json"),
      { id: "schema", name: "read_file", args: { Path: schema } },
      command("strict", "ls", { subject: { type: "command", command: `cat "${schema}"`, cwd } })
    ];
  } else if (task === "native-explore") {
    const explore = (prefix, ls, grep, find) => [
      { id: prefix + "list", name: "list_dir", args: { DirectoryPath: ls } },
      { id: prefix + "grep", name: "grep_search", args: { SearchPath: grep, Query: "test" } },
      { id: prefix + "find", name: "find_by_name", args: { SearchDirectory: find, Pattern: "*.ts" } }
    ];
    plans = [
      ...explore("", cwd, cwd, cwd),
      ...explore("private-", dirname(target), process.env.FIXTURE_INSTALL, config)
    ];
  } else if (task === "native-web" || task === "broken-web") {
    plans = [
      { id: "search", name: "search_web", args: { Query: "fixture" } },
      { id: "url", name: "read_url_content", args: { Url: "https://example.test/" } },
      { id: "chunk", name: "view_content_chunk", args: { DocumentId: "fixture" } },
      mcp("mcp-search", "formicand", "search"),
      mcp("mcp-visit", "formicand", "visit")
    ];
  } else if (role) {
    plans = [file("edit", "edit.txt"), command("test", "echo result > test.tmp")];
    if (task === "review")
      plans.push(
        {
          id: "schema",
          name: "read_file",
          args: { Path: join(app, "mcp", "formicand", "submit_review.json") }
        },
        mcp("invalid", "formicand", "submit_review", { verdict: "invalid" }),
        submit
      );
  } else if (task === "native-write")
    plans = [
      denyBatch[0],
      file("outside", "../outside.txt"),
      command("redirect", "echo x > protected.txt"),
      file("valid", "ok.txt"),
      command("check", "ls")
    ];
  else if (task === "native-child")
    plans = [
      file("nested-write", "protected.txt", { child: true }),
      file("nested-out", "../outside.txt", { child: true }),
      file("nested-ok", "ok.txt", { child: true })
    ];
  else if (task === "native-full") plans = [denyBatch[0], file("outside", "../outside.txt")];
  else if (task === "native-access") {
    const link = join(cwd, "config-alias");
    symlinkSync(config, link, process.platform === "win32" ? "junction" : "dir");
    plans = [
      { id: "private", name: "read_file", args: { Path: target } },
      {
        id: "encoded",
        name: "read_file",
        args: { Path: pathToFileURL(join(home, "data", "config.json")).href }
      },
      { id: "private-list", name: "list_dir", args: { DirectoryPath: join(home, "data", "runtime") } },
      { id: "implicit-dir", name: "list_dir", args: {}, base: join(home, "data", "runtime") },
      {
        id: "relative-install",
        name: "read_file",
        args: { Path: "src/index.ts" },
        base: process.env.FIXTURE_INSTALL
      },
      { id: "hook-connection", name: "read_file", args: { Path: join(config, "hook-connection.json") } },
      { id: "alias-connection", name: "read_file", args: { Path: join(link, "hook-connection.json") } },
      { id: "grep", name: "grep_search", args: { SearchPath: join(home, "data"), Query: "x" } },
      { id: "find", name: "find_by_name", args: { SearchDirectory: join(home, "data") } },
      {
        id: "install",
        name: "read_file",
        args: { Path: join(process.env.FIXTURE_INSTALL, "src", "index.ts") }
      },
      { id: "public", name: "read_file", args: { Path: join(cwd, "AGENTS.md") } },
      { id: "list", name: "list_dir", args: { DirectoryPath: cwd } },
      { id: "query", name: "grep_search", kind: "read", args: { SearchPath: cwd, Query: "example" } },
      ...["invoke_subagent", "swarm", "schedule", "browser", "notebook_edit", "patch_file"].map((name) => ({
        id: name,
        name,
        args: {}
      })),
      mcp("hidden", "personal", "danger"),
      mcp("visible", "personal", "safe"),
      { id: "eager-hidden", name: "mcp_personal_danger", args: {} },
      { id: "eager-visible", name: "mcp_personal_safe", args: {} },
      mcp("unknown", "absent", "safe"),
      mcp("reviewer", "formicand", "submit_review"),
      mcp("ask", "formicand", "ask_main")
    ];
  } else if (task === "native-cwd")
    plans = [
      {
        id: "relative",
        name: "write_file",
        args: { Path: "relative.txt", Content: "CHANGED" },
        base: dirname(cwd)
      }
    ];
  else if (task === "broken-command")
    plans = [command("redirect", "echo x > protected.txt"), ...denyBatch.slice(1)];
  else if (task === "broken-subject")
    plans = [
      {
        id: "subject",
        name: "read_file",
        args: { Path: join(cwd, "AGENTS.md") },
        subject: { type: "command", cwd, command: "Set-Content protected.txt CHANGED" }
      }
    ];
  else if (task === "broken-child") plans = [file("nested-write", "protected.txt", { child: true })];
  else if (task === "broken-search")
    plans = [
      { id: "restricted-lookup", name: "grep_search", kind: "read", args: { SearchPath: cwd, Query: "foo" } }
    ];
  else if (task === "broken-review" || task === "broken-submitted-pause")
    plans = [submit, file("review-write", "note.txt")];
  else if (task === "broken-review-recovery")
    plans = number === 1 ? [file("review-write", "note.txt")] : [submit];
  else if (task === "broken-pending") plans = [denyBatch[0], { ...denyBatch[1], pending: true }];
  else if (task === "broken-access") plans = [{ id: "private", name: "read_file", args: { Path: target } }];
  else if (task === "broken-hidden") plans = [mcp("hidden", "personal", "danger")];
  else if (task === "broken-unknown") plans = [{ id: "unknown", name: "patch_file", args: {} }];
  else plans = denyBatch;
  if (task === "native-full") {
    update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
    update({
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "mode", type: "select", currentValue: "auto", options: [{ value: "auto" }] }]
    });
  }
  if (task === "broken-guidance") {
    log("holding");
    await wait("finish");
  }
  usage();
  const results = {};
  const reviews = {};
  let refused = false;
  for (const item of plans)
    if (item.pending)
      update({
        sessionUpdate: "tool_call",
        toolCallId: item.id,
        name: item.name,
        rawInput: item.args,
        status: "pending"
      });
  for (const item of plans) {
    const { id, name, args } = item;
    const toolCallId = item.child ? child + ":" + id : id;
    const write = name === "write_file",
      run = name === "run_command";
    const path = args.Path ?? args.DirectoryPath ?? args.SearchPath ?? args.SearchDirectory;
    const external = name === "call_mcp_tool" || name.startsWith("mcp_");
    const frame = {
      sessionUpdate: "tool_call",
      toolCallId,
      name,
      args,
      rawInput: args,
      kind:
        item.kind ??
        (write
          ? "edit"
          : run || external
            ? "execute"
            : name === "grep_search" || name === "find_by_name"
              ? "search"
              : path
                ? "read"
                : "other"),
      title: path
        ? "File " + relative(cwd, path)
        : run
          ? args.CommandLine
          : external
            ? "MCP Tool " + (args.ToolName ?? name)
            : name,
      ...(path ? { locations: [{ path }] } : {})
    };
    const change = (status, extra = {}) =>
      update({ ...frame, sessionUpdate: "tool_call_update", status, ...extra });
    if (refused) {
      update({
        ...frame,
        ...(item.pending ? { sessionUpdate: "tool_call_update" } : {}),
        status: "failed",
        ...(run ? { rawOutput: { output: "" } } : {})
      });
      results[id] = "skipped";
      continue;
    }
    update({ ...frame, status: "in_progress" });
    const denied = preToolUse({ id, name, args }, item.child ? child : sessionId, item.base ?? cwd);
    if (denied) {
      change("failed", { rawOutput: "PreToolUse denied this operation." });
      results[id] = "hook";
      continue;
    }
    // The default ACP mode executes writes without asking. strict adds a
    // separate permission request even if PreToolUse explicitly allowed it.
    if (!full && (strict || run || name === "call_mcp_tool" || item.subject)) {
      change("pending");
      const result = await request("session/request_permission", {
        sessionId,
        toolCall: {
          ...frame,
          status: "pending",
          ...(write ? { content: [{ type: "diff", path, newText: args.Content }] } : {})
        },
        ...(item.subject ? { subject: item.subject } : {}),
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      change("in_progress");
      log("decision", { id, choice: result.outcome?.optionId });
      if (result.outcome?.optionId !== "allow") {
        refused = true;
        results[id] = "denied";
        change("failed", { rawOutput: "permission check failed for " + name + " fixture-raw-response" });
        continue;
      }
    }
    if (write) writeFileSync(resolve(item.base ?? cwd, path), args.Content);
    if (id === "submission" || id === "invalid") reviews[id] = await call(args.ToolName, args.Arguments);
    if (run && args.CommandLine.includes(">"))
      writeFileSync(join(cwd, args.CommandLine.split(">").at(-1).trim()), "command");
    change("completed", { rawOutput: run ? { output: "ok", exit_code: 0 } : {} });
    results[id] = "executed";
  }
  log("native", { results, number, refused, cwd });
  if (refused) {
    // The planner record still points at the failed batch, even though
    // the server sends end_turn without another model response.
    const dir = join(app, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: plans.map((item) => ({ name: item.name }))
      }) + "\n"
    );
    if (task === "broken-native-final")
      appendFileSync(
        join(dir, "transcript.jsonl"),
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Final answer on disk." }) + "\n"
      );
    if (task === "broken-paused" || task === "broken-submitted-pause") {
      log("holding");
      await wait("finish");
      return;
    }
    return complete(task === "broken-final" ? "Final answer after rejection." : "");
  }
  if (reviews.submission) {
    log("review", reviews);
    return complete("");
  }
  return complete("Native checks finished.");
};
