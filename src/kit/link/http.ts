import { request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import type { Readable } from "node:stream";
import { LinkError, type Link } from "./link.js";

/** The most of a JSON answer that is read; the other side has no reason to send more. */
const MAX_ANSWER = 1024 * 1024;

export interface LinkResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** Read it to the end or destroy it: the stream stays open on the link until then. */
  body: IncomingMessage;
}

/**
 * One HTTP exchange with the other side of a link, each on its own stream. An
 * Agent answers with the handlers its local control socket uses, a device with
 * its node routes. The answer comes back as it arrives, so an event stream can
 * be passed on piece by piece. Aborting drops the stream, not the link.
 */
export function linkExchange(
  link: Link,
  options: {
    method?: string;
    path: string;
    headers?: OutgoingHttpHeaders;
    /** A stream is passed on as it is read; name its length in the headers when it is known. */
    body?: Buffer | Readable;
    signal?: AbortSignal;
  }
): Promise<LinkResponse> {
  const { body } = options;
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        createConnection: () => link.openStream(),
        method: options.method ?? "GET",
        path: options.path,
        signal: options.signal,
        headers: {
          ...options.headers,
          connection: "close",
          ...(Buffer.isBuffer(body) ? { "content-length": body.length } : {})
        }
      },
      (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response })
    );
    outgoing.on("error", reject);
    if (body === undefined || Buffer.isBuffer(body)) outgoing.end(body);
    else {
      // A body cut short must not pass for a whole one.
      body.once("error", (error) => outgoing.destroy(error));
      body.once("close", () => {
        if (!body.readableEnded) outgoing.destroy(new LinkError("请求内容没有传完"));
      });
      body.pipe(outgoing);
    }
  });
}

/** One JSON exchange, read to the end. */
export async function linkRequest(
  link: Link,
  options: { method?: string; path: string; body?: unknown; signal?: AbortSignal }
): Promise<{ status: number; text: string }> {
  const response = await linkExchange(link, {
    method: options.method,
    path: options.path,
    signal: options.signal,
    ...(options.body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(options.body)) })
  });
  let text = "";
  response.body.setEncoding("utf8");
  for await (const chunk of response.body) {
    text += chunk as string;
    if (text.length > MAX_ANSWER) throw new LinkError("对方的回复太大");
  }
  return { status: response.status, text };
}
