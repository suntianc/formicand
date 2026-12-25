// Startup and thread lifecycle adapted from Paseo 41b6cfdc codex-app-server-agent.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra) and T3 Code 450315e7
// CodexAdapter.ts (MIT). Each Formicand runner owns one stdio app-server.
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../kit/is-record.js";
import { pathExists } from "../../kit/path-exists.js";
import { rateLimits } from "../codex-probe.js";
import { LocalFailure, saveLocalSession } from "../launch.js";
import type { UsageWindow } from "../probe.js";
import type { LocalRun } from "../runner.js";

import { codexConfig, codexServers } from "./config.js";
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
    const open = (env: NodeJS.ProcessEnv) =>
      new CodexClient(
        input.executablePath,
        appServerArgs(launch.inheritUserConfig),
        input.cwd,
        env,
        input.signal,
        (method, p) => {
          if (method === "account/rateLimits/updated") limits = rateLimits(p).limits;
          else turn?.observe(method, p);
        },
        async (method, p) => turn?.answer(method, p)
      );
    const settings = async (server: CodexClient) =>
      codexConfig(
        input,
        home,
        mcp,
        (await server.request("config/read", { cwd: input.cwd, includeLayers: false, excludeOrigins: true }))
          .config
      );
    let config;
    if (home.source && (await pathExists(join(home.source, "config.toml")))) {
      // A private home cannot see an explicit distrust of the parent repository.
      // Read only the trust decision through Codex, without starting a user thread.
      const reader = open(input.env);
      try {
        await initialize(reader);
        config = await settings(reader);
      } finally {
        await reader.close();
      }
    }
    client = open(home.env);
    const userAgent = await initialize(client);
    const { account } = await client.request("account/read", { refreshToken: false });
    if (account === null) throw loginError();
    if (!isRecord(account) || typeof account.type !== "string" || !account.type.trim()) throw protocolError();
    config ??= await settings(client);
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
      await client?.close(turn?.active);
    } finally {
      await home.close();
    }
  }
}
