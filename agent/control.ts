import { randomBytes } from "node:crypto";
import { chmod, rm, unlink } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { connect } from "node:net";
import { controlProof, type ControlAddress } from "../src/kit/link/local.js";
import { writePrivate } from "./secrets.js";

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

const PROOF = /^\/proof\?nonce=([0-9a-f]{64})$/;

/**
 * Holding the control address is what makes a service the only one for its
 * data home: the address stays taken while its owner lives. Where the address
 * has a key, the service proves to each client that it can write there.
 */
export async function listenControl(
  { path: address, key: keyFile }: ControlAddress,
  handler: RequestListener
): Promise<Server> {
  const key = randomBytes(32).toString("hex");
  let keyWritten = () => {};
  const written = new Promise<void>((resolve) => (keyWritten = resolve));
  const server = createServer((request, response) => {
    const nonce = keyFile === undefined ? undefined : PROOF.exec(request.url ?? "")?.[1];
    if (nonce === undefined) handler(request, response);
    else void written.then(() => response.end(controlProof(key, nonce)));
  });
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
    // Only once the address is held, so that a second service starting does not replace the first one's key.
    if (keyFile !== undefined) await writePrivate(keyFile, Buffer.from(key));
    keyWritten();
  } catch (error) {
    server.close();
    // Whoever waits for a proof gets none, and would keep the process from ending.
    server.closeAllConnections();
    throw error;
  }
  return server;
}

/** Takes away a stopped service's key, which would only serve a program that passes for it. */
export async function dropControlKey({ key }: ControlAddress): Promise<void> {
  if (key === undefined) return;
  try {
    // Windows refuses while a virus scanner looks at it.
    await rm(key, { force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.error("没能删掉本机通道的密钥，下次启动会换新的：", error);
  }
}

/** Lets go of the address. The key goes while it is still held, as by then it can only be this service's own. */
export async function closeControl(server: Server, address: ControlAddress): Promise<void> {
  await dropControlKey(address);
  // Open event streams would hold the server open.
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
