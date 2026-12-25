import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord } from "../../kit/is-record.js";
import type { Frame } from "./protocol.js";

// Called only after the local tool service has validated host and bearer.
export function preToolUse(
  sessionId: string,
  check: (id: string, call: Frame) => Promise<{ decision: string; reason?: string }>
) {
  const deny = { decision: "deny", reason: "Formicand could not verify this tool call. Do not retry it." };
  async function receive(req: IncomingMessage) {
    const size = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(size) || size < 1 || size > 32 * 1024 * 1024) return deny;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!isRecord(data) || data.hookEventName !== "PreToolUse" || !isRecord(data.toolCall)) return deny;
    const { id, name, args } = data.toolCall;
    if (typeof id !== "string" || !id || typeof name !== "string" || !name || !isRecord(args)) return deny;
    if (data.rootConversationId !== undefined && data.rootConversationId !== sessionId) return deny;
    // A nested conversation has a different ID and can run in a different
    // directory. Use the same scoped ID as agy's relayed permission frame.
    const child =
      typeof data.conversationId === "string" && data.conversationId !== sessionId
        ? data.conversationId
        : undefined;
    const key = child && !id.startsWith(child + ":") ? child + ":" + id : id;
    return check(key, { toolCallId: key, name, rawInput: args, cwd: data.cwd });
  }
  return async (req: IncomingMessage, res: ServerResponse) => {
    const result = await receive(req).catch((error: unknown) => {
      console.error(
        "[formicand] Antigravity PreToolUse",
        error instanceof SyntaxError ? "invalid input" : "check failed"
      );
      return deny;
    });
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  };
}
