import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse
} from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";

/** The backend's routes for a paired Queen; what she asks herself reaches nothing outside them. */
const NODE_ROUTES = "/api/node/";
/**
 * What a page has no use for: the desktop host's own routes, the ones Queen answers for, and the
 * sessions that let this computer's windows in.
 */
const NOT_A_PAGES = /^\/api\/(?:host|node|session)(?:\/|$)/;
/** What a page and a backend say to each other in headers; the session is this window's own. */
const REQUEST_HEADERS = [
  "accept",
  "content-type",
  "content-length",
  "range",
  "if-range",
  "if-none-match",
  "x-formicand-history",
  "x-formicand-detail-revision",
  "x-formicand-read-only"
];
/** Meant for one connection, not for whoever is behind it. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding"]);
/** More than a job's text takes. */
const MAX_BODY = 256 * 1024;
/** Shorter than the time Queen waits, so she hears that the backend did not answer. */
const BACKEND_MS = 10_000;

/** The backend a computer's requests go to, and the session they use. */
export interface NodeBackend {
  url: string;
  token: string;
}

export interface NodeServer {
  /** Takes one stream of the link to Queen. */
  serve(stream: Duplex): void;
  /** Takes one stream of a direct link from another of the owner's computers. */
  serveWindow(stream: Duplex): void;
  close(): void;
}

/**
 * Answers what comes to this computer over its links, with its own session.
 * On the link to the paired Queen she asks `/node/…`, which goes to the
 * backend's `/api/node/…`. On a direct link it is the owner at another of
 * their computers, and `/api/…` goes where this computer's own window would
 * send it. Neither gets at what is the other's, nor at anything else.
 */
export function createNodeServer({
  getBackend,
  fetchImpl = fetch,
  timeoutMs = BACKEND_MS
}: {
  getBackend: () => NodeBackend | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): NodeServer {
  const send = (response: ServerResponse, status: number, body: string) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(body);
  };
  const refuse = (response: ServerResponse, status: number, error: string, code?: string) =>
    send(response, status, JSON.stringify({ error, code }));

  /** What was sent, or undefined when it is too long. */
  async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
    // Refused unread: giving up part way would drop the stream the answer goes out on.
    if (Number(request.headers["content-length"]) > MAX_BODY) return undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) return undefined;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** One request of another computer's window, passed both ways as it arrives. */
  async function answerWindow(request: IncomingMessage, response: ServerResponse, backend: NodeBackend) {
    const path = String(request.url);
    const { origin } = new URL(backend.url);
    const target = URL.canParse(path, origin) ? new URL(path, origin) : undefined;
    if (
      target?.origin !== origin ||
      !target.pathname.startsWith("/api/") ||
      NOT_A_PAGES.test(target.pathname)
    )
      return refuse(response, 404, "没有这个接口");
    const headers: OutgoingHttpHeaders = { "x-formicand-token": backend.token };
    for (const name of REQUEST_HEADERS)
      if (request.headers[name] !== undefined) headers[name] = request.headers[name];
    const outgoing = httpRequest(target, { method: request.method, headers });
    // The window that asked has gone, or moved on: the backend need not go on answering.
    response.once("close", () => outgoing.destroy());
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      outgoing.once("response", resolve);
      outgoing.on("error", reject);
      // A body cut short must not pass for a whole one.
      request.once("close", () => {
        if (!request.complete) outgoing.destroy(new Error("请求内容没有传完"));
      });
      request.pipe(outgoing);
      // eslint-disable-next-line no-restricted-syntax -- the page is told that this computer's backend could not be reached; one that left hears nothing
    }).catch(() => undefined);
    if (response.destroyed) return;
    if (!reply) return refuse(response, 502, "没能连上这台电脑的 Formicand 后台", "computer_unreachable");
    response.writeHead(
      reply.statusCode ?? 502,
      Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !HOP_HEADERS.has(name)))
    );
    response.flushHeaders();
    // eslint-disable-next-line no-restricted-syntax -- either side left part way, and the other sees its stream cut
    await pipeline(reply, response).catch(() => undefined);
  }

  /** One question of Queen's. */
  async function answerQueen(request: IncomingMessage, response: ServerResponse, backend: NodeBackend) {
    const path = String(request.url);
    const target = path.startsWith("/node/") ? new URL(`/api${path}`, backend.url) : undefined;
    // Checked once parsed, as `..` in a path is resolved by then.
    if (!target?.pathname.startsWith(NODE_ROUTES)) return refuse(response, 404, "没有这个接口");
    const { method } = request;
    if (method !== "GET" && method !== "POST") return refuse(response, 405, "没有这个接口");
    const body = method === "POST" ? await readBody(request) : undefined;
    if (method === "POST" && !body) return refuse(response, 413, "内容太长");
    let reply: { status: number; body: string };
    try {
      const answered = await fetchImpl(target, {
        method,
        body: body && new Uint8Array(body),
        headers: {
          "x-formicand-token": backend.token,
          ...(body ? { "content-type": "application/json" } : {})
        },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
      reply = { status: answered.status, body: await answered.text() };
    } catch (error) {
      return refuse(
        response,
        502,
        (error as Error).name === "TimeoutError"
          ? "这台电脑的 Formicand 没有及时回应"
          : "没能连上这台电脑的 Formicand 后台"
      );
    }
    send(response, reply.status, reply.body);
  }

  // Neither listens: only streams of the encrypted links are handed to them.
  const serverFor = (answer: typeof answerQueen) =>
    createServer((request, response) => {
      const backend = getBackend();
      if (!backend) {
        refuse(response, 503, "这台电脑的 Formicand 还没有准备好");
        return;
      }
      answer(request, response, backend).catch((error: unknown) => {
        console.warn("回应 Queen 或另一台电脑的请求失败", (error as Error).message);
        if (response.headersSent) response.destroy();
        else refuse(response, 500, "这台电脑的 Formicand 出错了");
      });
    });
  const queen = serverFor(answerQueen);
  const windows = serverFor(answerWindow);
  return {
    serve: (stream) => {
      queen.emit("connection", stream);
    },
    serveWindow: (stream) => {
      windows.emit("connection", stream);
    },
    close: () => {
      queen.closeAllConnections();
      windows.closeAllConnections();
    }
  };
}
