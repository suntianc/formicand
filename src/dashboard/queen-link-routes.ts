import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, responseSignal, sendJson } from "./http.js";
import type { LocalPrincipal } from "./local-access.js";

export interface QueenLinkStatus {
  /** This computer's fingerprint, once it has a key. */
  device: string | null;
  queen: {
    fingerprint: string;
    /** Null for a Queen on this computer. */
    host: string | null;
    port: number;
    version: string | null;
    connected: boolean;
    /** Why Queen ended the link itself, as when she removed this computer. */
    closed: string | null;
    /** Why the last try to connect failed. */
    failure: string | null;
  } | null;
  /** Why the kept pairing can no longer be used. */
  problem: string | null;
  /** While nothing is paired: whether a Queen runs on this computer, which takes it without a code. */
  localQueen: boolean;
}

export interface QueenLinkPending {
  expiresAt: string;
  /** The two fingerprints the owner compares with what Queen shows. */
  device: string;
  queen: string;
}

/** The server edition's own link to Queen, which its command manages through these routes. */
export interface QueenLink {
  /** Connect to the paired Queen, if any, and stay connected. */
  start(): Promise<void>;
  status(): Promise<QueenLinkStatus>;
  /** Pair with the Queen a code names, or without one with the Queen on this computer. */
  pair(
    code: string | undefined,
    onPending: (pending: QueenLinkPending) => void,
    signal: AbortSignal
  ): Promise<{ queen: string; version: string | null }>;
  /**
   * Whether Queen has removed this computer: "later" when she is told once she
   * can be reached, "never" when the kept pairing is of no use to tell her with.
   */
  unpair(): Promise<{ told: "now" | "later" | "never" }>;
  close(): void;
}

/**
 * `/api/queen-link`: who this computer answers to. Only the host credential
 * reaches it, so neither Queen, nor the owner at another computer through her,
 * nor an Agent working here with its run credential can change the pairing.
 */
export async function handleQueenLinkRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  link: QueenLink | undefined,
  principal: LocalPrincipal
): Promise<boolean> {
  if (url.pathname !== "/api/queen-link" && url.pathname !== "/api/queen-link/pair") return false;
  if (principal.kind !== "host")
    throw new HttpError(
      403,
      "只能在这台机器上用 formicand 命令管理和 Queen 的配对",
      "host_credential_required"
    );
  if (!link) throw new HttpError(404, "这个后台由桌面版 Formicand 连接 Queen", "queen_link_unavailable");
  response.setHeader("cache-control", "no-store");
  const route = `${request.method ?? ""} ${url.pathname}`;
  if (route === "GET /api/queen-link") sendJson(response, 200, await link.status());
  else if (route === "DELETE /api/queen-link") sendJson(response, 200, await link.unpair());
  else if (route === "POST /api/queen-link/pair") {
    const { code } = await readJsonBody(request, 16 * 1024);
    if (code !== undefined && typeof code !== "string") throw new HttpError(400, "配对码须是文字");
    await pair(response, link, code);
  } else throw new HttpError(405, "method not allowed");
  return true;
}

/**
 * Pairing waits for the owner to answer at Queen, so it is told line by line:
 * `pending` when they are being asked, then `paired` or `failed`. A caller that
 * goes away cancels it.
 */
async function pair(response: ServerResponse, link: QueenLink, code: string | undefined) {
  const say = (line: Record<string, unknown>) => {
    if (!response.headersSent) response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.write(`${JSON.stringify(line)}\n`);
  };
  try {
    const paired = await link.pair(
      code,
      (pending) => say({ state: "pending", ...pending }),
      responseSignal(response)
    );
    say({ state: "paired", ...paired });
  } catch (error) {
    if (response.destroyed) return;
    say({ state: "failed", error: error instanceof Error ? error.message : String(error) });
  }
  response.end();
}
