import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { linkExchange, type LinkResponse } from "../src/kit/link/http.js";
import type { LinkServer } from "./link-server.js";

/** A paired device asks another computer's Formicand as if it sat in front of it: `/computers/<id>/api/…`. */
const COMPUTER = /^\/computers\/([0-9a-f]{4}(?:-[0-9a-f]{4}){3})(\/api\/.+)$/;

/** What a page and a backend say to each other in headers; anything else, a session above all, stays behind. */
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
const RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "cache-control",
  "etag",
  "x-formicand-replayed"
];

function pick(headers: IncomingHttpHeaders, names: string[]): OutgoingHttpHeaders {
  return Object.fromEntries(
    names.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]])
  );
}

export const isComputerRequest = (url: string | undefined) => COMPUTER.test(url ?? "");

/** Whether an online computer lets the owner's other computers work in it. */
export function controllable(links: LinkServer, id: string): boolean {
  const reached = links.linkOf(id);
  return reached !== undefined && reached.link.flow && reached.hello.node !== undefined;
}

/**
 * Pass one request between two of the owner's computers, both ways as it
 * arrives. Only a paired device's link brings these here: the brain's own
 * tools reach a computer through its node routes alone.
 */
export async function passToComputer(links: LinkServer, request: IncomingMessage, response: ServerResponse) {
  const [, id = "", path = ""] = COMPUTER.exec(request.url ?? "") ?? [];
  const refuse = (status: number, code: string, error: string) => {
    const text = JSON.stringify({ error, code });
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(text)
    });
    response.end(text);
  };
  const reached = links.linkOf(id);
  if (!reached) {
    refuse(502, "computer_offline", "这台电脑不在线");
    return;
  }
  if (!controllable(links, id)) {
    refuse(502, "computer_outdated", "这台电脑上的 Formicand 版本太旧，升级后才能在这里操作");
    return;
  }
  const left = new AbortController();
  response.once("close", () => left.abort());
  let answer: LinkResponse;
  try {
    answer = await linkExchange(reached.link, {
      method: request.method,
      path: `/window${path}`,
      headers: pick(request.headers, REQUEST_HEADERS),
      signal: left.signal,
      ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request })
    });
  } catch (error) {
    if (left.signal.aborted) return;
    refuse(
      502,
      "computer_unreachable",
      `连不上这台电脑：${error instanceof Error ? error.message : String(error)}`
    );
    return;
  }
  response.writeHead(answer.status, pick(answer.headers, RESPONSE_HEADERS));
  // An event stream says nothing for a while after it opens, and the page waits to hear that it did.
  response.flushHeaders();
  try {
    await pipeline(answer.body, response);
  } catch (error) {
    // Either side left part way; the other sees its stream cut, as it would on one machine.
    if (!left.signal.aborted && !reached.link.closed) throw error;
  }
}
