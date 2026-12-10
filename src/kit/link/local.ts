import { createHash } from "node:crypto";
import { request } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The personal Agent keeps its own data home and never reads or writes Formicand's. */
export function agentHome(env: NodeJS.ProcessEnv, home = homedir()): string {
  return resolve(env.FORMICAND_AGENT_HOME || join(home, ".formicand-agent"));
}

/**
 * Local commands reach the running service through a Unix socket in its data
 * home, or a named pipe on Windows. Only the owning user can open either, so
 * this channel needs no token; nothing on it is reachable over the network.
 */
export function controlAddress(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    const address = join(home, "agent.sock");
    // Unix socket paths are capped near 104 bytes and a longer one is silently cut short.
    if (Buffer.byteLength(address) > 103) throw new Error(`personal Agent 数据目录的路径太长：${home}`);
    return address;
  }
  // Windows paths are case-insensitive: one data home must name one pipe.
  const id = createHash("sha256").update(home.toLowerCase()).digest("hex").slice(0, 24);
  return `\\\\.\\pipe\\formicand-agent-${id}`;
}

/**
 * Where the Agent writes its key and device port when it adds this machine's
 * desktop. A data home is the user's own, so a desktop that reads the same here
 * as the channel answered knows it is not another user's server on a named
 * pipe, which anyone on Windows may create first.
 */
export function localJoinFile(home: string): string {
  return join(home, "local-join.json");
}

export class AgentNotRunningError extends Error {}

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
    ? new AgentNotRunningError("personal Agent 没有运行")
    : error;
}

/** One request to the service: its status and the text it answered. Aborting drops the connection. */
export function controlExchange(
  address: string,
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  body?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ status: number; text: string }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        socketPath: address,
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
  address: string,
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  body?: Record<string, unknown>
): Promise<unknown> {
  const { status, text } = await controlExchange(address, path, method, body);
  if (status !== 200) throw new Error(`personal Agent 返回 ${String(status)}：${serviceError(text)}`);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`personal Agent 返回的不是 JSON：${String(error)}`, { cause: error });
  }
}

/**
 * Follow a stream of JSON lines from the service. `done` settles when the
 * service ends the stream or `close` is called.
 */
export function controlEvents(address: string, path: string, onEvent: (event: unknown) => void) {
  let close = () => {};
  const done = new Promise<void>((resolve, reject) => {
    const outgoing = request({ socketPath: address, path }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`personal Agent 返回 ${String(response.statusCode)}`));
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
    close = () => {
      outgoing.destroy();
      resolve();
    };
  });
  return { done, close: () => close() };
}
