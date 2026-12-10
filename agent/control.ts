import { chmod, unlink } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { connect } from "node:net";

export class AgentAlreadyRunningError extends Error {}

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
