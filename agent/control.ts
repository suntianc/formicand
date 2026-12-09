import { createHash } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { createServer, request, type RequestListener, type Server } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";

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

export class AgentAlreadyRunningError extends Error {}
export class AgentNotRunningError extends Error {}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function listen(server: Server, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Whether a live service answers on the address. */
function answers(address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(address);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      if (code(error) === "ECONNREFUSED" || code(error) === "ENOENT") resolve(false);
      else reject(error);
    });
  });
}

/**
 * Holding the control address is what makes a service the only one for its
 * data home: the address stays taken while its owner lives.
 */
export async function listenControl(address: string, handler: RequestListener): Promise<Server> {
  const server = createServer(handler);
  try {
    await listen(server, address);
  } catch (error) {
    if (code(error) !== "EADDRINUSE") throw error;
    if (await answers(address)) throw new AgentAlreadyRunningError("这个数据目录已有 personal Agent 在运行");
    // A killed service leaves its Unix socket file behind; nothing answers it, so it can be replaced.
    await unlink(address);
    await listen(server, address);
  }
  try {
    // The data home may already exist with wider permissions; the socket itself stays the owner's.
    if (!address.startsWith("\\\\.\\pipe\\")) await chmod(address, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return server;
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
