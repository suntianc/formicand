import { mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { controlAddress, listenControl } from "./control.js";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { loadIdentity, type AgentIdentity } from "./identity.js";
import {
  changedAgentModel,
  MODEL_KEY,
  ModelFieldError,
  readAgentModel,
  saveAgentModel,
  testAgentModel
} from "./model.js";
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

const BODY_LIMIT = 64 * 1024;

/** The JSON object a request carries. */
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new RequestInputError("请求内容太大");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestInputError("请求内容不是 JSON");
    throw error;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new RequestInputError("请求内容须为 JSON 对象");
  return body as Record<string, unknown>;
}

/** The model fields of a request, and the key if one was typed. */
async function modelInput(request: IncomingMessage) {
  const body = await readBody(request);
  if (body.apiKey !== undefined && typeof body.apiKey !== "string")
    throw new ModelFieldError("apiKey", "API Key 格式不对");
  const changes = Object.fromEntries(
    (["baseUrl", "model", "api"] as const)
      .filter((name) => body[name] !== undefined)
      .map((name) => [name, body[name]])
  );
  return { changes, key: body.apiKey };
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
    else if (request.method === "GET" && request.url === "/model") {
      const [model, key] = await Promise.all([readAgentModel(options.home), store.get(MODEL_KEY)]);
      json(response, 200, { model: model ?? null, hasKey: key !== undefined, keyStore: store.kind });
    } else if (request.method === "PUT" && request.url === "/model") {
      const { changes, key } = await modelInput(request);
      const model = await changedAgentModel(options.home, changes);
      await saveAgentModel(options.home, store, model, key);
      json(response, 200, { model, hasKey: true, keyStore: store.kind });
    } else if (request.method === "POST" && request.url === "/model/test") {
      const { changes, key } = await modelInput(request);
      json(response, 200, await testAgentModel(store, await changedAgentModel(options.home, changes), key));
    } else if (request.method === "POST" && request.url === "/pairing") {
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
      if (error instanceof RequestInputError)
        json(response, 400, {
          error: error.message,
          ...(error instanceof ModelFieldError ? { field: error.field } : {})
        });
      else {
        console.error(error);
        json(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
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
