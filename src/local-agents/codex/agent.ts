// Startup and thread lifecycle adapted from Paseo 41b6cfdc codex-app-server-agent.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra) and T3 Code 450315e7
// CodexAdapter.ts (MIT). Each Formicand runner owns one stdio app-server.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../kit/is-record.js";
import { rateLimits } from "../codex-probe.js";
import { LocalFailure, saveLocalSession } from "../launch.js";
import type { UsageWindow } from "../probe.js";
import type { LocalRun } from "../runner.js";

import { codexAccess, codexConfig, codexServers } from "./config.js";
import { codexDiagnostic, codexError, loginError, protocolError } from "./errors.js";
import { appServerArgs, codexHome } from "./launch.js";
import { CodexClient } from "./transport.js";
import { runTurns, type CodexTurn } from "./turn.js";

async function initialize(client: CodexClient) {
  const init = await client.request("initialize", {
    clientInfo: { name: "formicand", title: "Formicand", version: "1" },
    capabilities: { experimentalApi: true }
  });
  if (typeof init.userAgent !== "string" || !init.userAgent.trim()) throw protocolError();
  client.notify("initialized");
  return init.userAgent;
}

async function readConfig(client: CodexClient, cwd: string) {
  const { config } = await client.request("config/read", { cwd, includeLayers: false, excludeOrigins: true });
  if (!isRecord(config)) throw protocolError();
  return config;
}

// Only an explicit distrust changes the default for a writable private session.
// Let Codex interpret TOML when necessary, without giving this reader any tools.
async function userProjects(input: LocalRun, source: string) {
  const text = await readFile(join(source, "config.toml"), { encoding: "utf8", signal: input.signal }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      if (["EISDIR", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code ?? "")) {
        console.error("[formicand] Codex project trust unavailable", error.code);
        return "";
      }
      throw error;
    }
  );
  // Escapes in a quoted key or value can hide either marker. Keep this a
  // conservative fast path and leave decoding and project lookup to Codex.
  const escaped = /\\(?:u[\da-f]{4}|U[\da-f]{8}|x[\da-f]{2}|[ \t]*\r?\n)/i.test(text);
  if (
    !escaped &&
    (!text.includes("trust_level") || (codexAccess(input).writable && !text.includes("untrusted")))
  )
    return;

  let reader: CodexClient | undefined;
  try {
    reader = new CodexClient(
      input.executablePath,
      appServerArgs(false),
      input.cwd,
      input.env,
      AbortSignal.any([input.signal, AbortSignal.timeout(4000)]),
      () => {},
      async () => undefined
    );
    await initialize(reader);
    return (await readConfig(reader, input.cwd)).projects;
  } catch (error) {
    input.signal.throwIfAborted();
    // A broken personal config must not prevent a private session from starting.
    console.error(codexDiagnostic(error), "project trust unavailable");
  } finally {
    // This process answers one question, so nothing it started may outlive it, however it ended.
    await reader?.close({ stopTree: true });
  }
}

async function confirmTools(
  client: CodexClient,
  threadId: string,
  tools: LocalRun["tools"],
  serverName: string
) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const { data } = await client.request(
      "mcpServerStatus/list",
      {
        threadId,
        serverName,
        detail: "toolsAndAuthOnly"
      },
      Math.max(1, deadline - Date.now())
    );
    const server = Array.isArray(data)
      ? data.filter(isRecord).find((row) => row.name === serverName)
      : undefined;
    if (!server) break;
    if (server.runtimeStatus === "starting" || server.runtimeStatus === "notStarted") {
      await delay(150, undefined, { signal: client.signal });
      continue;
    }
    const list = server.tools;
    if (
      server.runtimeStatus === "connected" &&
      server.httpUrl === tools.url &&
      isRecord(list) &&
      tools.names.every((name) => isRecord(list[name]) && list[name].name === name)
    )
      return;
    break;
  }
  throw new LocalFailure("Codex 未接通 Formicand 工具，请检查 MCP 设置并更新程序后重新检测。");
}

export async function runCodex(input: LocalRun) {
  const { launch, original, tools, sessionDirectory } = input;
  const home = await codexHome(input.env, launch.inheritUserConfig, sessionDirectory);
  let client: CodexClient | undefined;
  let turn: CodexTurn | undefined;
  let limits: UsageWindow[] = [];
  try {
    const mcp = codexServers(input, home.env);
    const projects = home.source ? await userProjects(input, home.source) : undefined;
    client = new CodexClient(
      input.executablePath,
      appServerArgs(launch.inheritUserConfig),
      input.cwd,
      home.env,
      input.signal,
      (method, p) => {
        if (method === "account/rateLimits/updated") limits = rateLimits(p).limits;
        else turn?.observe(method, p);
      },
      async (method, p) => turn?.answer(method, p)
    );
    const userAgent = await initialize(client);
    const { account } = await client.request("account/read", { refreshToken: false });
    if (account === null) throw loginError();
    if (!isRecord(account) || typeof account.type !== "string" || !account.type.trim()) throw protocolError();
    const current = await readConfig(client, input.cwd);
    if (projects != null) current.projects = projects;
    const config = await codexConfig(input, home, mcp, current);
    const started = original
      ? await client.request("thread/resume", {
          ...config.thread,
          threadId: original.sessionId,
          excludeTurns: true
        })
      : await client.request("thread/start", config.thread);
    const threadId = await config.confirm(started);
    await confirmTools(client, threadId, tools, config.formicand);
    const version = /\/(\d+\.\d+\.\d+[-.\w]*)/.exec(userAgent)?.[1];
    await saveLocalSession(sessionDirectory, {
      program: "codex",
      sessionId: threadId,
      model: launch.model,
      version: version ?? launch.version ?? original?.version ?? ""
    });
    return await runTurns(input, client, threadId, config, (active) => {
      turn = active;
    });
  } catch (error) {
    if (!input.signal.aborted && !(error instanceof LocalFailure)) console.error(codexDiagnostic(error));
    const failure = codexError(error, launch.model, limits);
    if (!failure.exhausted || failure.exhausted.resetsAt || !client || client.signal.aborted) throw failure;
    // A limits read is optional and belongs only to the usage error that caused it.
    const usage = await client.request("account/rateLimits/read", {}, 1500).catch(() => {
      throw failure;
    });
    throw codexError(error, launch.model, rateLimits(usage).limits);
  } finally {
    try {
      await client?.close({ interrupt: turn?.active });
    } finally {
      await home.close();
    }
  }
}
