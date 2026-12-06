import { mkdir } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { controlAddress, listenControl } from "./control.js";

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
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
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
  const server = await listenControl(address, (request, response) => {
    if (request.method === "GET" && request.url === "/status") json(response, 200, status);
    else json(response, 404, { error: "没有这个接口" });
  });
  return {
    status,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
  };
}
