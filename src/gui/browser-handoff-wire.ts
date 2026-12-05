import type { Readable, Writable } from "node:stream";
import { z } from "zod";

export const extensionOrigins = [
  "chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/",
  "chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/"
];
export const messageObject = z.record(z.string(), z.unknown());
// A viewport screenshot fits. Chrome itself refuses more than 1 MB toward the extension.
export const maxHandoffFrameBytes = 8 * 1024 * 1024;

export function writeMessage(output: Writable, value: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length > maxHandoffFrameBytes) throw new Error("浏览器消息过长");
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32LE(payload.length);
  payload.copy(frame, 4);
  output.write(frame);
}

/** Chrome Native Messaging frames may be split or coalesced at arbitrary byte boundaries. */
export async function* readMessages(input: Readable) {
  let buffer: Buffer = Buffer.alloc(0);
  for await (const chunk of input) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk as Uint8Array)]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE();
      if (!length || length > maxHandoffFrameBytes) throw new Error("无效的浏览器消息长度");
      if (buffer.length < 4 + length) break;
      const value = messageObject.parse(JSON.parse(buffer.toString("utf8", 4, 4 + length)));
      buffer = buffer.subarray(4 + length);
      yield value;
    }
  }
  if (buffer.length) throw new Error("浏览器消息不完整");
}

export const receiverSchema = z.object({
  id: z.uuid(),
  taskKey: z.string().regex(/^[a-f0-9]{64}$/),
  label: z.string().max(80),
  pid: z.int().positive(),
  port: z.int().min(1).max(65535),
  secret: z.string().regex(/^[0-9a-f]{64}$/)
});
export type Receiver = z.infer<typeof receiverSchema>;
