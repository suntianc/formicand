import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** A stable protocol code, for clients that branch on outcomes instead of prose. */
    readonly code?: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Cancel pending native work when the requesting HTTP client goes away. */
export function responseSignal(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  if (response.destroyed) controller.abort();
  else
    response.once("close", () => {
      if (!response.writableFinished) controller.abort();
    });
  return controller.signal;
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": String(response.getHeader("cache-control") ?? "no-cache"),
    "x-content-type-options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

/** Shared transport validation; domain routers translate errors into their own envelopes. */
export async function readJsonBody(
  request: IncomingMessage,
  limit = 4 * 1024 * 1024
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "请求体过大");
    chunks.push(Buffer.from(chunk));
  }
  if (!size) return {};
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HttpError(400, "请求体必须是 JSON 对象");
  return value as Record<string, unknown>;
}

export function presentedCredential(request: IncomingMessage): string | undefined {
  const direct = request.headers["x-formicand-token"];
  if (typeof direct === "string" && direct) return direct;
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    const bearer = authorization.slice("Bearer ".length).trim();
    if (bearer) return bearer;
  }
  return undefined;
}

export function sameSecret(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * This server is a local, single-user API, not a remotely accessible backend.
 * Check Host as well as Origin, so DNS rebinding cannot turn it into one.
 * Non-browser local clients (Main and MCP) intentionally need no Origin header.
 */
export function localRequestUrl(request: IncomingMessage, dashboardUrl: string): URL {
  const local = new URL(dashboardUrl);
  const host = request.headers.host;
  const localhost = `localhost:${local.port}`;
  if (host !== local.host && host !== localhost) throw new HttpError(403, "只能通过本机地址访问 Formicand");
  const origin = `${local.protocol}//${host}`;
  const requested = request.headers.origin;
  if (
    (requested !== undefined && requested !== origin) ||
    request.headers["sec-fetch-site"] === "cross-site"
  ) {
    throw new HttpError(403, "请从 Formicand 界面访问本地 API");
  }
  const url = new URL(request.url ?? "/", origin);
  if (url.origin !== origin) throw new HttpError(403, "请求地址不是本地 Formicand");
  return url;
}
