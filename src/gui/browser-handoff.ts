import { randomUUID } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { createServer, type Socket, type Server } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../storage/atomic-file.js";

const pageId = z.string().uuid();
const elementId = z.string().min(1).max(80);
export const handoffCommand = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list") }).strict(),
  z.object({ operation: z.literal("observe"), pageId }).strict(),
  z.object({ operation: z.literal("click"), pageId, elementId }).strict(),
  z.object({ operation: z.literal("fill"), pageId, elementId, value: z.string().max(4000) }).strict(),
  z.object({ operation: z.literal("select"), pageId, elementId, value: z.string().max(512) }).strict()
]);
type Command = z.infer<typeof handoffCommand>;
const stateMessage = z
  .object({
    type: z.literal("state"),
    origin: z.string().url().max(2048),
    title: z.string().max(256),
    paused: z.boolean()
  })
  .strict();
const replyMessage = z
  .object({
    type: z.literal("reply"),
    id: z.string().uuid(),
    result: z
      .object({
        ok: z.boolean(),
        text: z.string().max(30000),
        dispatchStatus: z.enum(["sent", "not_sent", "unknown"])
      })
      .strict()
  })
  .strict();
type Reply = z.infer<typeof replyMessage>["result"];
type Page = {
  id: string;
  socket: Socket;
  origin: string;
  title: string;
  paused: boolean;
  pauseKey?: string;
  pending?: { id: string; finish: (reply: Reply) => void };
};

export function handoffPipe(id: string) {
  return "\\\\.\\pipe\\formicand-browser-" + id;
}

/** The native host relays Chromium's bounded length-prefixed JSON frames unchanged. */
export function handoffFrame(value: unknown): Buffer {
  const data = Buffer.from(JSON.stringify(value));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([size, data]);
}
export function receiveHandoffFrames(socket: Socket, receive: (value: unknown) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE();
      if (!size || size > 256 * 1024) {
        socket.destroy();
        return;
      }
      if (buffer.length < size + 4) return;
      const frame = buffer.subarray(4, 4 + size);
      buffer = buffer.subarray(4 + size);
      try {
        receive(JSON.parse(frame.toString("utf8")));
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error("Invalid handoff frame"));
        return;
      }
      if (socket.destroyed) return;
    }
  });
}
const uncertain = {
  ok: false,
  text: "连接或当前操作已中断。重新观察页面后再决定下一步。",
  dispatchStatus: "unknown"
} as const;

export class BrowserHandoff {
  private readonly id = randomUUID();
  private readonly key = randomUUID();
  private readonly peers = new Map<string, Page>();
  private readonly sockets = new Set<Socket>();
  private server?: Server;
  private starting?: Promise<void>;
  private closed = false;
  constructor(
    private readonly directory: string,
    private readonly label: string,
    private readonly workspace?: string
  ) {}
  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("此任务的标签页交接已结束"));
    return (this.starting ??= this.listen().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    }));
  }
  private async listen() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (this.closed) return;
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(handoffPipe(this.id), () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    try {
      await atomicWrite(
        join(this.directory, this.id + ".json"),
        JSON.stringify({
          label: this.label.slice(0, 160),
          key: this.key,
          pid: process.pid,
          startedAt: Math.round(Date.now() - process.uptime() * 1000),
          workspace: this.workspace
        }),
        { exclusive: true, mode: 0o600 }
      );
    } catch (error) {
      server.close();
      throw error;
    }
  }
  private accept(socket: Socket) {
    if (this.closed || this.sockets.size >= 16) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    let authenticated = false;
    let page: Page | undefined;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      if (page) {
        this.peers.delete(page.id);
        page.pending?.finish(uncertain);
      }
    });
    receiveHandoffFrames(socket, (message) => {
      if (!authenticated) {
        const control = z
          .object({
            key: z.literal(this.key),
            operator: z.enum(["status", "pause", "end"]),
            pageId: pageId.optional()
          })
          .strict()
          .safeParse(message);
        if (control.success) {
          const { operator, pageId: target } = control.data;
          const held = target ? this.peers.get(target) : undefined;
          if (operator !== "status" && !held) {
            socket.end(handoffFrame({ error: "此标签页交接已结束" }));
            return;
          }
          if (held && operator === "pause") {
            held.pauseKey = randomUUID();
            held.paused = true;
            held.pending?.finish(uncertain);
            held.socket.write(handoffFrame({ type: "pause", key: held.pauseKey }));
          }
          if (held && operator === "end") {
            this.peers.delete(held.id);
            held.socket.destroy();
          }
          socket.end(handoffFrame({ pages: this.listPages() }));
          return;
        }
        const hello = z
          .object({ key: z.literal(this.key) })
          .strict()
          .safeParse(message);
        if (!hello.success) {
          socket.destroy();
          return;
        }
        authenticated = true;
        socket.write(handoffFrame({ type: "connected" }));
        return;
      }
      const resume = z
        .object({ type: z.literal("resume"), key: z.string().uuid() })
        .strict()
        .safeParse(message);
      if (resume.success && page) {
        if (page.pauseKey === resume.data.key) delete page.pauseKey;
        return;
      }
      const state = stateMessage.safeParse(message);
      if (state.success) {
        const { origin, title, paused } = state.data;
        const target = new URL(origin);
        if (
          !["http:", "https:"].includes(target.protocol) ||
          target.origin !== origin ||
          (page && page.origin !== origin)
        ) {
          socket.destroy();
          return;
        }
        if (!page) {
          page = { id: randomUUID(), socket, origin, title, paused };
          this.peers.set(page.id, page);
          socket.setTimeout(0);
        } else {
          page.title = title;
          page.paused = paused;
          if (paused) page.pending?.finish(uncertain);
        }
        return;
      }
      const reply = replyMessage.safeParse(message);
      if (!reply.success || !page) {
        socket.destroy();
        return;
      }
      if (page.pending?.id === reply.data.id) page.pending.finish(reply.data.result);
    });
  }
  private listPages() {
    return Array.from(this.peers.values(), (p) => ({
      pageId: p.id,
      origin: p.origin,
      title: p.title,
      paused: p.paused || Boolean(p.pauseKey)
    }));
  }
  async execute(command: Command, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.start();
    signal?.throwIfAborted();
    if (command.operation === "list") return { pages: this.listPages(), receiver: this.label };
    const page = this.peers.get(command.pageId);
    if (!page || page.paused || page.pauseKey || this.closed)
      throw new Error("标签页未交接或已暂停，请在扩展内确认");
    if (page.pending) throw new Error("此页仍有操作执行中");
    return new Promise<Reply>((resolve) => {
      const id = randomUUID();
      // An outstanding write may have reached the page. End this grant on cancellation.
      const stop = () => {
        page.socket.destroy();
        finish(uncertain);
      };
      const timer = setTimeout(stop, 12000);
      const finish = (reply: Reply) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        delete page.pending;
        resolve(reply);
      };
      page.pending = { id, finish };
      signal?.addEventListener("abort", stop, { once: true });
      page.socket.write(handoffFrame({ type: "command", id, command }));
    });
  }
  async close() {
    this.closed = true;
    if (this.starting) await Promise.allSettled([this.starting]);
    for (const socket of this.sockets) socket.destroy();
    if (this.server?.listening) await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    await unlink(join(this.directory, this.id + ".json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
