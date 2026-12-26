// Copied into an isolated executable directory by local-programs.mjs.
// Only the read-only discovery protocols are implemented. An unexpected prompt fails the probe.
const { readFileSync, appendFileSync, realpathSync } = require("node:fs");
const { join, basename, dirname } = require("node:path");
const { createInterface } = require("node:readline");
const home = process.env.HOME ?? process.env.USERPROFILE;
const command = basename(process.argv[1])
  .replace(/\.cjs$/, "")
  .replace(/^cli.js$/, "claude");
const args = process.argv.slice(2);
const { mode, version } = JSON.parse(readFileSync(join(home, command + ".json"), "utf8"));
function record(fields) {
  appendFileSync(join(home, "probes.jsonl"), JSON.stringify({ command, pid: process.pid, ...fields }) + "\n");
}
const send = (reply) => process.stdout.write(JSON.stringify(reply) + "\n");
function hang() {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
function unexpected() {
  record({ unexpected: true });
  process.exit(2);
}
record({
  args,
  cwd: process.cwd(),
  entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
  leaked: Object.keys(process.env).filter((key) =>
    /^(FORMICAND_|PI_|CODEX_THREAD_ID|CLAUDECODE|CLAUDE_CODE_SESSION_ID|ANTHROPIC_API_KEY|OPENAI_API_KEY|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)/i.test(
      key
    )
  )
});
if (args[0] === "--version") {
  if (mode === "hang-version") return hang();
  if (mode === "binary") return process.stdout.write(Buffer.from([0xff, 0x80, 49, 46, 50, 46, 51]));
  if (mode === "oversize") return process.stdout.write("a".repeat(5 * 1024 * 1024));
  if (mode === "crash") {
    process.stderr.write("private-error-from-program");
    process.exitCode = 1;
    return;
  }
  console.log(command + " " + version);
  return;
}
if (mode === "late-exit") {
  process.stdin.once("end", () => setTimeout(() => record({ finished: true }), 850));
}
if (mode === "flood") {
  // Exceed the reader limit without a newline. Stay alive even when the reader closes its pipe.
  process.stdout.on("error", () => {});
  process.stdout.write("x".repeat(8 * 1024 * 1024));
  return hang();
}
if (mode === "hang") return hang();
if (mode === "garbled") return process.stdout.write(Buffer.from([0xfe, 0xff, 10]));
if (mode === "unsupported") {
  process.stderr.write("unknown subcommand: private-command");
  process.exitCode = 1;
  return;
}
const loggedIn = mode !== "login" && mode !== "login-hang";
if (command === "agy" && args[0] !== "acp") {
  if (
    args[0] !== "--log-file" ||
    basename(args[1]) !== "usage.log" ||
    realpathSync(dirname(args[1])) !== realpathSync(process.cwd()) ||
    !["usage --json", "-p /usage --output-format json"].includes(args.slice(2).join(" "))
  )
    unexpected();
  if (mode === "hang-usage") return hang();
  if (mode === "no-usage") return console.log("unsupported");
  if (mode === "account") {
    // The two groups from agy usage --json, with reset times relative to the test.
    const group = (name, prefix, weekly, hours) => ({
      name,
      buckets: [
        {
          id: prefix + "-weekly",
          name: "Weekly Limit Remaining",
          window: "weekly",
          remaining_fraction: weekly,
          reset_time: new Date(Date.now() + 3 * 86400000).toISOString()
        },
        {
          id: prefix + "-5h",
          name: "Five Hour Limit Remaining",
          window: "5h",
          remaining_fraction: hours,
          reset_time: new Date(Date.now() + 4 * 3600000).toISOString()
        }
      ]
    });
    const groups = [
      group("Gemini Models", "gemini", 0.32970088720321655, 0.942211389541626),
      group("Claude and GPT models", "3p", 0.5, 0)
    ];
    return send({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  }
  send({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        plan: "Pro",
        groups:
          mode === "mixed-pools"
            ? [
                { name: "Flash", buckets: [{ id: "flash", remaining_fraction: 0 }] },
                { name: "Pro", buckets: [{ id: "pro", remaining_fraction: 0.25 }] }
              ]
            : mode === "family-pools"
              ? [
                  { name: "Gemini Models", buckets: [{ id: "gemini-5h", remaining_fraction: 0 }] },
                  { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: 1 }] }
                ]
              : [
                  {
                    name: "Gemini",
                    buckets: [
                      {
                        id: "fast",
                        name: "Fast",
                        window: "5h",
                        remaining_fraction: 0.25,
                        reset_time: "2031-01-01T00:00:00Z"
                      },
                      { id: "all", window: "weekly", remaining_fraction: mode === "recovered" ? 0.5 : 0 },
                      { id: "disabled", disabled: true, remaining_fraction: 1 },
                      { id: "missing", remaining_fraction: null },
                      { id: "bonus", remaining_fraction: 1.1, reset_time: "1970-01-01T00:00:00Z" }
                    ]
                  }
                ]
      }
    }
  });
  return;
}
if (
  command === "codex" &&
  (args[0] !== "app-server" || !args.includes("notify=[]") || !args.includes("features.hooks=false"))
)
  unexpected();
if (command === "agy" && (args[0] !== "acp" || !args.includes("--gemini-dir"))) unexpected();

const accountModels = {
  "gemini-neon": "Gemini Neon",
  "gemini-carbon": "Gemini Carbon",
  "gemini-helium": "Gemini Helium",
  "gemini-hydrogen": "Gemini Hydrogen",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5"
};
const models =
  mode === "account"
    ? Object.keys(accountModels)
    : mode === "family-pools"
      ? ["gemini-4-neon", "claude-4", "gpt-5"]
      : ["flash", "pro"];
const option = (id, currentValue, values) => ({
  id,
  name: id,
  type: "select",
  currentValue,
  options: values.map((value) => ({ value, name: accountModels[value] ?? value.toUpperCase() }))
});
const options = (model) => [
  option("mode", "default", ["default", "auto"]),
  option("model", model, models),
  model === "flash"
    ? option("thought_level", "low", ["low", "high"])
    : option("thought_level", "high", ["medium", "high"])
];
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const method = msg.method ?? msg.request?.subtype;
  record({
    method,
    ...(command === "claude" ? { skipBehaviors: msg.request?.skip_behaviors } : { params: msg.params })
  });
  const success = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (command === "codex") {
    switch (method) {
      case "initialize":
        send({ method: "account/updated", params: { ignored: true } });
        if (mode === "missing-handshake") {
          hang();
          return success({});
        }
        return success({ userAgent: "fixture" });
      case "initialized":
        return;
      case "account/read":
        if (mode === "missing-account-type") return success({ account: {} });
        if (mode === "old-rpc") return fail(-32601, "missing");
        if (mode === "abrupt") return process.exit(1);
        if (mode === "delayed-account" || mode === "available-delayed") {
          // A stale reply and an unrelated notification precede the actual account.
          send({ jsonrpc: "2.0", id: -1, result: { account: null } });
          send({ method: "account/updated", params: { ignored: true } });
          return setTimeout(() => success({ account: { type: "chatgpt", planType: "plus" } }), 1500);
        }
        return success({
          account: loggedIn
            ? {
                type: "chatgpt",
                planType: mode === "account" ? "prolite" : "plus",
                email: "secret@example.invalid"
              }
            : null
        });
      case "model/list":
        if (mode === "bad-page") return success({ bad: true });
        if (mode === "empty") return success({ data: [] });
        if (msg.params.cursor && mode !== "loop")
          return success({
            data: [
              {
                id: "mini",
                defaultReasoningEffort: "none",
                supportedReasoningEfforts: [{ reasoningEffort: "none" }]
              },
              { id: "hidden", hidden: true }
            ]
          });
        return success({
          data: [
            {
              id: "model",
              displayName: "Model",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "high" },
                { reasoningEffort: "future" }
              ],
              defaultReasoningEffort: "low"
            }
          ],
          nextCursor: "next"
        });
      case "account/rateLimits/read":
        if (mode === "no-usage") return fail(-32601, "unsupported");
        if (mode === "slow-usage") return;
        return success({
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: mode === "available-delayed" ? 20 : 100,
              windowDurationMins: 300,
              resetsAt: 1924992000
            },
            secondary: { usedPercent: 30, windowDurationMins: 10080 }
          },
          rateLimitsByLimitId: {
            special: { limitName: "Dedicated", individualLimit: { remainingPercent: 70 } }
          }
        });
      default:
        return unexpected();
    }
  }
  if (command === "agy") {
    switch (method) {
      case "initialize":
        if (mode === "missing-handshake" || mode === "missing-http" || mode === "missing-version") hang();
        return success({
          protocolVersion: mode === "missing-handshake" ? undefined : 1,
          agentCapabilities: { mcpCapabilities: { http: mode === "missing-http" ? undefined : true } },
          authMethods: [],
          agentInfo: { name: "agy", version: mode === "missing-version" ? undefined : version },
          _meta: mode === "plan" ? { plan: "Basic" } : undefined
        });
      case "session/new":
        if (mode === "login-hang" || mode === "missing-mode") hang();
        if (!loggedIn) return fail(-32000, "Authentication required");
        success({
          sessionId: "probe",
          configOptions: options(models[0]).filter((o) => mode !== "missing-mode" || o.id !== "mode")
        });
        if (mode === "missing-commands") return hang();
        return send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "probe",
            update: { sessionUpdate: "available_commands_update", availableCommands: [] }
          }
        });
      case "session/set_config_option":
        if (mode === "ignored-model") return success({ configOptions: options("flash") });
        return success({ configOptions: options(msg.params.value) });
      default:
        return unexpected();
    }
  }
  if (command === "claude") {
    if (msg.type !== "control_request") return unexpected();
    const control = (response) =>
      send({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response }
      });
    switch (method) {
      case "initialize":
        if (mode === "broken-init") {
          control({ models: null });
          return hang();
        }
        if (mode === "login-hang") hang();
        return control({
          commands: [],
          agents: [],
          models: [
            ...(mode === "account" ? [{ value: "default", displayName: "Default (recommended)" }] : []),
            {
              value: "sonnet[1m]",
              displayName: "Sonnet",
              supportsEffort: true,
              supportedEffortLevels: ["low", "medium", "high", "max"]
            },
            { value: "lite", displayName: "Lite", supportsEffort: false }
          ],
          account: !loggedIn
            ? { tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" }
            : mode === "no-plan"
              ? { apiKeySource: "user", apiProvider: "firstParty" }
              : { subscriptionType: "max", email: "secret@example.invalid", tokenSource: "claude.ai" }
        });
      case "get_usage":
        if (mode === "hang-usage") return hang();
        if (mode === "no-usage") return control({ rate_limits_available: false });
        return control({
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 100, resets_at: "2031-01-01T00:00:00Z" },
            seven_day: { utilization: 4 },
            seven_day_opus: null
          }
        });
      default:
        return unexpected();
    }
  }
  unexpected();
});
