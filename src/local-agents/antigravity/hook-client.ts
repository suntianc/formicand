// One short-lived process per tool call. Keep startup to Node builtins and
// leave every permission decision to the runner. Never forward lastUserInput.
import { readFileSync } from "node:fs";
import { request } from "node:http";

async function relay() {
  const connection: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (
    !connection ||
    typeof connection !== "object" ||
    !("port" in connection) ||
    typeof connection.port !== "number" ||
    !("authorization" in connection) ||
    typeof connection.authorization !== "string"
  )
    throw new Error("Invalid hook endpoint");
  const { port, authorization } = connection;
  const input: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (!input || typeof input !== "object") throw new Error("Invalid hook input");
  const body = JSON.stringify(
    Object.fromEntries(
      Object.entries(input).filter(([key]) =>
        ["toolCall", "cwd", "hookEventName", "conversationId", "rootConversationId"].includes(key)
      )
    )
  );
  return new Promise<string>((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/pre-tool-use",
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(25000),
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body)
        }
      },
      (res) => {
        let reply = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          reply += chunk;
        });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode === 200 && reply) resolve(reply);
          else reject(new Error("Permission check failed"));
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

// agy ignores hook crashes and malformed output. Return a valid refusal
// even for transport errors. The CLI's strict setting is independent.
void relay().then(
  (reply) => process.stdout.write(reply),
  () =>
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: "Formicand could not verify this tool call. Do not retry it."
      })
    )
);
