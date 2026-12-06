import { mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { controlAddress, listenControl } from "./control.js";
import { loadIdentity, type AgentIdentity } from "./identity.js";
import { PairingCodes } from "./pairing.js";
import { svgQr } from "./qr.js";
import { openSecretStore } from "./secrets.js";
import { tailscaleName } from "./tailscale.js";

export interface AgentStatus {
  app: "formicand-agent";
  version: string;
  pid: number;
  startedAt: string;
  home: string;
}

export interface AgentService {
  status: AgentStatus;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  // A fixed length keeps the reply plain for the native programs' small HTTP readers.
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text)
  });
  response.end(text);
}

/** The resident service. Only one runs per data home; a second start is refused. */
export async function startAgentService(options: { home: string; version: string }): Promise<AgentService> {
  const address = controlAddress(options.home);
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const status: AgentStatus = {
    app: "formicand-agent",
    version: options.version,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    home: options.home
  };
  const store = await openSecretStore(options.home);
  // Read from the keychain when first needed, not at every start.
  let identity: Promise<AgentIdentity> | undefined;
  const pairing = new PairingCodes();
  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.method === "GET" && request.url === "/status") json(response, 200, status);
    else if (request.method === "POST" && request.url === "/pairing") {
      identity ??= loadIdentity(store).catch((error: unknown) => {
        identity = undefined;
        throw error;
      });
      const [self, host] = await Promise.all([identity, tailscaleName()]);
      const offer = pairing.issue(self, host);
      json(response, 200, { ...offer, qrSvg: svgQr(offer.code) });
    } else json(response, 404, { error: "没有这个接口" });
  }
  const server = await listenControl(address, (request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error(error);
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  return {
    status,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}
