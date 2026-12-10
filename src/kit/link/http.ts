import { request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import type { Link } from "./link.js";

export interface LinkResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** Read it to the end or destroy it: the stream stays open on the link until then. */
  body: IncomingMessage;
}

/**
 * One HTTP exchange with the Agent over a link, each on its own stream: the
 * Agent answers it with the handlers its local control socket uses. The answer
 * comes back as it arrives, so an event stream can be passed on piece by piece.
 */
export function linkExchange(
  link: Link,
  options: { method?: string; path: string; headers?: OutgoingHttpHeaders; body?: Buffer }
): Promise<LinkResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        createConnection: () => link.openStream(),
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          ...options.headers,
          connection: "close",
          ...(options.body === undefined ? {} : { "content-length": options.body.length })
        }
      },
      (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response })
    );
    outgoing.once("error", reject);
    outgoing.end(options.body);
  });
}

/** One JSON exchange, read to the end. */
export async function linkRequest(
  link: Link,
  options: { method?: string; path: string; body?: unknown }
): Promise<{ status: number; text: string }> {
  const response = await linkExchange(link, {
    method: options.method,
    path: options.path,
    ...(options.body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(options.body)) })
  });
  let text = "";
  response.body.setEncoding("utf8");
  for await (const chunk of response.body) text += chunk as string;
  return { status: response.status, text };
}
