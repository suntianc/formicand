// Ported from T3 Code 450315e7 AntigravityConfig.ts, AntigravityAcpSupport.ts
// and Drivers/AntigravityDriver.ts (MIT), and Paseo 41b6cfdc provider.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra).
import type { McpServer } from "@agentclientprotocol/sdk";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { isRecord } from "../../kit/is-record.js";
import { isHttpServer } from "../../kit/mcp/mcp-config.js";
import { isLocalModelId } from "../selection.js";
import { visibleServers } from "../servers.js";
import type { LocalRun } from "../runner.js";
import { AgyFailure } from "./errors.js";
import type { AgyClient, Frame } from "./protocol.js";

export function compareAntigravityVersions(version: string, right: readonly number[]) {
  const left = version.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = left[index] - right[index];
    if (difference !== 0) return difference;
  }
  return 0;
}

const entry = z.object({ value: z.string().min(1), name: z.string().optional() });
const option = z.object({
  type: z.literal("select"),
  id: z.string().min(1),
  currentValue: z.string().min(1),
  options: z.array(z.union([entry, z.object({ options: z.array(entry) })]))
});
export function select(options: unknown, key: string) {
  if (!Array.isArray(options)) return;
  const found = option.safeParse(
    options.find((item) => isRecord(item) && (item.id === key || item.category === key))
  );
  if (!found.success) return;
  const { id, currentValue, options: values } = found.data;
  return {
    id,
    current: currentValue,
    entries: values.flatMap((item) => ("value" in item ? [item] : item.options))
  };
}

export async function initialize(client: AgyClient) {
  const init = await client.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "formicand", version: "1" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
  });
  const info = init.agentInfo,
    caps = init.agentCapabilities;
  const version =
    isRecord(info) && typeof info.name === "string" && info.name.trim() && typeof info.version === "string"
      ? /\b(\d+\.\d+\.\d+)\b/.exec(info.version)?.[1]
      : undefined;
  if (init.protocolVersion !== 1 || !version || !isRecord(caps)) throw new AgyFailure("handshake");
  if (compareAntigravityVersions(version, [1, 5, 1]) < 0) throw new AgyFailure("version");
  if (!isRecord(caps.mcpCapabilities) || caps.mcpCapabilities.http !== true) throw new AgyFailure("mcp");
  const ext = isRecord(caps._meta) ? caps._meta.antigravity : undefined;
  const append = isRecord(ext) && isRecord(ext.systemPrompt) && ext.systemPrompt.append === true;
  const sessions = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
  return {
    version,
    plan: isRecord(init._meta) ? init._meta.plan : undefined,
    append,
    resume: isRecord(sessions.resume),
    load: caps.loadSession === true || isRecord(sessions.load),
    eager: compareAntigravityVersions(version, [1, 5, 26]) >= 0
  };
}

export function sessionIdentity(opened: Frame, prior?: string) {
  const id = opened.sessionId === undefined ? prior : opened.sessionId;
  if (
    typeof id !== "string" ||
    !/^[a-z0-9][a-z0-9_.-]{0,254}$/i.test(id) ||
    id.includes("..") ||
    id.endsWith(".") ||
    (prior && prior !== id)
  )
    throw new AgyFailure(prior ? "session" : "protocol");
  return id;
}

const pairs = (object?: Record<string, string>) =>
  Object.entries(object ?? {}).map(([name, value]) => ({ name, value }));
function servers(tools: LocalRun["tools"]) {
  const result: McpServer[] = [];
  for (const { name, config } of visibleServers(tools)) {
    if (isHttpServer(config))
      result.push({ type: "http", name, url: config.url, headers: pairs(config.headers) });
    else result.push({ name, command: config.command, args: config.args ?? [], env: pairs(config.env) });
  }
  return result;
}

export async function changeOption(client: AgyClient, sessionId: string, configId: string, value: string) {
  const { configOptions } = await client.request("session/set_config_option", { sessionId, configId, value });
  if (!Array.isArray(configOptions)) throw new AgyFailure("protocol");
  return configOptions;
}

export function modeOption(session: Frame) {
  const mode = select(session.configOptions, "mode");
  if (mode) return mode;
  const modes = session.modes;
  if (!isRecord(modes) || !Array.isArray(modes.availableModes) || typeof modes.currentModeId !== "string")
    return;
  const entries = modes.availableModes.flatMap((item) =>
    isRecord(item) && typeof item.id === "string" ? [{ value: item.id }] : []
  );
  return { id: undefined, current: modes.currentModeId, entries };
}

export async function openSession(client: AgyClient, input: LocalRun, full: boolean) {
  const { launch, tools, original, cwd } = input;
  const { version, append, eager, resume, load } = await initialize(client);
  const instructions = [
    tools.prompt,
    "Read the project's AGENTS.md and CLAUDE.md when present. Use the formicand MCP tools for this assignment. Ask Maestro through ask_main, never an interactive prompt. Work directly without delegating or scheduling background work.",
    !launch.inheritUserConfig ? "Do not add your signature or a co-author trailer to commits." : "",
    !tools.allowed.includes("edit") && !tools.allowed.includes("write") ? "This role cannot edit files." : ""
  ]
    .filter(Boolean)
    .join("\n\n");
  const meta = {
    ...(append ? { systemPrompt: { append: instructions } } : {}),
    ...(eager ? { eagerMcpServers: ["formicand"] } : {})
  };
  const params = {
    cwd,
    mcpServers: servers(tools),
    ...(append || eager ? { _meta: { antigravity: meta } } : {})
  };
  let opened: Frame;
  if (original) {
    if (!resume && !load) throw new AgyFailure("session");
    opened = await client.request(resume ? "session/resume" : "session/load", {
      ...params,
      sessionId: original.sessionId
    });
  } else opened = await client.request("session/new", params);
  const sessionId = sessionIdentity(opened, original?.sessionId);
  // load can replay the original transcript. Do not attach the turn listener
  // until initial commands and all configuration replies have arrived.
  await client.initialized(sessionId, tools.listed);
  // Paseo acp-internal/connection.ts: before 1.5.15 load may keep sending
  // historical updates after its reply. Drain those only BEFORE the first
  // prompt. This compatibility delay plays no role in settling a turn.
  if (original && !resume && compareAntigravityVersions(version, [1, 5, 15]) < 0) {
    let last = Date.now();
    const deadline = last + 45_000;
    client.update = (id) => {
      if (id === sessionId) last = Date.now();
    };
    try {
      while (Date.now() - last < 200) {
        if (Date.now() > deadline) throw new AgyFailure("session");
        await delay(200, {}, { signal: client.signal });
      }
    } finally {
      client.update = undefined;
    }
  }
  let options = opened.configOptions;
  const model = select(options, "model");
  if (!model || !isLocalModelId(model.current)) throw new AgyFailure("protocol");
  if (!model.entries.some((item) => item.value === launch.model)) throw new AgyFailure("model", launch.model);
  if (model.current !== launch.model) options = await changeOption(client, sessionId, model.id, launch.model);
  const levels = select(options, "thought_level");
  const effort =
    launch.effort === "off" && levels?.entries.some((item) => item.value === "none") ? "none" : launch.effort;
  if (effort) {
    if (!levels?.entries.some((item) => item.value === effort)) throw new AgyFailure("effort");
    if (levels.current !== effort) options = await changeOption(client, sessionId, levels.id, effort);
  }
  // agy's "auto" can edit outside the workspace without asking. Use
  // "default" for callbacks. Full access is an explicit command-line flag.
  if (!full) {
    const mode = select(opened.configOptions, "mode")
      ? select(options, "mode")
      : modeOption({ ...opened, configOptions: options });
    if (!mode?.entries.some((item) => item.value === "default")) throw new AgyFailure("mode");
    if (mode.current !== "default") {
      if (mode.id) options = await changeOption(client, sessionId, mode.id, "default");
      else await client.setDefaultMode(sessionId);
    }
    if (mode.id && select(options, "mode")?.current !== "default") throw new AgyFailure("mode");
  }
  if (select(options, "model")?.current !== launch.model) throw new AgyFailure("model", launch.model);
  if (effort && select(options, "thought_level")?.current !== effort) throw new AgyFailure("effort");
  return { version, sessionId, brief: append ? input.brief : instructions + "\n\n" + input.brief };
}
