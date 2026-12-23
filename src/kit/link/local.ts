import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Agent, request, type ClientRequestArgs } from "node:http";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { RequestInputError } from "../request-input-error.js";

/** The personal Agent keeps its own data home and never reads or writes Formicand's. */
export function agentHome(env: NodeJS.ProcessEnv, home = homedir()): string {
  return resolve(env.FORMICAND_AGENT_HOME || join(home, ".formicand-agent"));
}

/** Where the service on this machine answers. */
export interface ControlAddress {
  /** The Unix socket, or the named pipe on Windows. */
  path: string;
  /**
   * The file the service leaves its key in, on Windows: anyone on the machine
   * may create a named pipe first, so what answers one proves that it reads
   * this data home before anything is sent to it.
   */
  key?: string;
}

/**
 * Local commands reach the running service through a Unix socket in its data
 * home, where only the owning user can put one, or a named pipe on Windows.
 * Only that user can write to either, so what comes in needs no token;
 * nothing on this channel is reachable over the network.
 */
export function controlAddress(home: string, platform: NodeJS.Platform = process.platform): ControlAddress {
  if (platform !== "win32") {
    const path = join(home, "agent.sock");
    // Unix socket paths are capped near 104 bytes and a longer one is silently cut short.
    if (Buffer.byteLength(path) > 103) throw new Error(`Queen 数据目录的路径太长：${home}`);
    return { path };
  }
  // Windows paths are case-insensitive: one data home must name one pipe.
  const id = createHash("sha256").update(home.toLowerCase()).digest("hex").slice(0, 24);
  return { path: `\\\\.\\pipe\\formicand-agent-${id}`, key: join(home, "control-key") };
}

/** What a service that holds the key answers to a client's nonce. */
export const controlProof = (key: string, nonce: string) =>
  createHmac("sha256", key).update(nonce).digest("hex");

/**
 * Where the Agent writes its key and device port when it adds this machine's
 * desktop. A data home is the user's own, so a desktop that reads the same here
 * as the channel answered knows it is not another user's server on a named
 * pipe. It asks this way, sending nothing secret, as an Agent from before
 * `ControlAddress.key` has no other proof to give.
 */
export function localJoinFile(home: string): string {
  return join(home, "local-join.json");
}

export class AgentNotRunningError extends Error {}

/** Something answers in the service's place, or a version from before it could prove itself. */
export class UnprovenAgentError extends RequestInputError {
  constructor() {
    super("应答的程序不能证明它是你的 Queen，没有向它发送内容；请运行 queen restart 后再试");
  }
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/** The service answers failures with {"error": "..."}; anything else is shown as it came. */
function serviceError(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return body;
}

function notRunning(error: Error): Error {
  return code(error) === "ECONNREFUSED" || code(error) === "ENOENT"
    ? new AgentNotRunningError("Queen 没有运行")
    : error;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

/** A single connection, never opened again: what is sent over it reaches whoever gave the proof. */
class OneConnection extends Agent {
  private opened = false;

  constructor() {
    super({ keepAlive: true, maxSockets: 1 });
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void
  ): Duplex | null | undefined {
    if (this.opened) {
      callback?.(new Error("和 Queen 的连接断开了"), new Socket());
      return undefined;
    }
    this.opened = true;
    return super.createConnection(options, callback);
  }
}

/**
 * How long the proof may take. A service that has just started gives it once
 * its key is written, which a virus scanner can hold up for five seconds; a
 * program that took the pipe first may never answer.
 */
const PROOF_MS = 8_000;

/** A connection to the service that has proved itself; the caller destroys it. */
async function proven(path: string, keyFile: string, signal?: AbortSignal): Promise<Agent> {
  const agent = new OneConnection();
  const late = AbortSignal.timeout(PROOF_MS);
  try {
    const nonce = randomBytes(32).toString("hex");
    const { status, text } = await exchange({ socketPath: path, agent }, `/proof?nonce=${nonce}`, {
      signal: signal ? AbortSignal.any([signal, late]) : late
    }).catch((error: unknown) => {
      if (late.aborted && !signal?.aborted) throw new UnprovenAgentError();
      throw error;
    });
    // Read after the answer: a service that has just started writes the key before it gives one.
    const key = await readFile(keyFile, "utf8").catch((error: unknown) => {
      if (code(error) === "ENOENT") throw new UnprovenAgentError();
      throw error;
    });
    const expected = Buffer.from(controlProof(key, nonce));
    const answered = Buffer.from(text);
    if (status !== 200 || answered.length !== expected.length || !timingSafeEqual(answered, expected))
      throw new UnprovenAgentError();
    return agent;
  } catch (error) {
    agent.destroy();
    throw error;
  }
}

/** One request to the service: its status and the text it answered. Aborting drops the connection. */
export async function controlExchange(
  { path: socketPath, key }: ControlAddress,
  path: string,
  method: Method = "GET",
  body?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ status: number; text: string }> {
  if (key === undefined) return exchange({ socketPath }, path, { method, body, signal });
  const agent = await proven(socketPath, key, signal);
  try {
    return await exchange({ socketPath, agent }, path, { method, body, signal });
  } finally {
    agent.destroy();
  }
}

function exchange(
  over: { socketPath: string; agent?: Agent },
  path: string,
  { method, body, signal }: { method?: Method; body?: Record<string, unknown>; signal?: AbortSignal }
): Promise<{ status: number; text: string }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        ...over,
        path,
        method,
        signal,
        ...(payload === undefined
          ? {}
          : {
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload)
              }
            })
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
        response.on("error", reject);
      }
    );
    outgoing.once("error", (error) => reject(notRunning(error)));
    outgoing.end(payload);
  });
}

/** A request the service must answer with 200 and JSON; anything else is an error naming why. */
export async function controlRequest(
  address: ControlAddress,
  path: string,
  method: Method = "GET",
  body?: Record<string, unknown>
): Promise<unknown> {
  const { status, text } = await controlExchange(address, path, method, body);
  if (status !== 200) throw new Error(`Queen 返回 ${String(status)}：${serviceError(text)}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Queen 返回的不是 JSON：${String(error)}`, { cause: error });
  }
}

/**
 * Follow a stream of JSON lines from the service. `done` settles when the
 * service ends the stream or `close` is called.
 */
export function controlEvents(address: ControlAddress, path: string, onEvent: (event: unknown) => void) {
  const { path: socketPath, key } = address;
  const closing = new AbortController();
  const follow = async () => {
    if (key === undefined) return events({ socketPath }, path, onEvent, closing.signal);
    const agent = await proven(socketPath, key, closing.signal);
    try {
      await events({ socketPath, agent }, path, onEvent, closing.signal);
    } finally {
      agent.destroy();
    }
  };
  const done = follow().catch((error: unknown) => {
    if (!closing.signal.aborted) throw error;
  });
  return { done, close: () => closing.abort() };
}

function events(
  over: { socketPath: string; agent?: Agent },
  path: string,
  onEvent: (event: unknown) => void,
  signal: AbortSignal
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const outgoing = request({ ...over, path, signal }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`Queen 返回 ${String(response.statusCode)}`));
        response.resume();
        return;
      }
      let buffer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (line) onEvent(JSON.parse(line));
        }
      });
      response.on("end", resolve);
      response.on("error", reject);
    });
    outgoing.once("error", (error) => reject(notRunning(error)));
    outgoing.end();
  });
}
