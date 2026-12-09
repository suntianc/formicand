import { request } from "node:http";
import type { Link } from "./link.js";

/**
 * One HTTP exchange with the Agent over a link, each on its own stream: the
 * Agent answers it with the handlers its local control socket uses.
 */
export function linkRequest(
  link: Link,
  options: { method?: string; path: string; body?: unknown }
): Promise<{ status: number; text: string }> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        createConnection: () => link.openStream(),
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          connection: "close",
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) })
        }
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
        response.on("error", reject);
      }
    );
    outgoing.once("error", reject);
    outgoing.end(payload);
  });
}
