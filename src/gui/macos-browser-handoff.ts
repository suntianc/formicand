import { createBrowserCursor } from "../platform/browser-handoff.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { readMessages, writeMessage } from "./browser-handoff-wire.js";
import { pageInput } from "./browser-handoff-input.js";

const token = z.string().min(1).max(180);
const coordinate = z.int().min(-100_000).max(100_000);
const size = z.int().min(1).max(100_000);
const cursorBounds = z.object({ left: coordinate, top: coordinate, width: size, height: size });
const pageSchema = z.object({
  pageId: z.uuid(),
  origin: z.url().max(4096),
  url: z.url().max(4096).optional(),
  title: z.string().max(256)
});
const resultSchema = z.object({
  ok: z.boolean(),
  text: z.string().max(100_000),
  dispatchStatus: z.enum(["not_sent", "sent", "unknown"]).optional(),
  pageId: z.uuid().optional(),
  image: z.base64().max(10_000_000).optional(),
  mimeType: z.literal("image/jpeg").optional(),
  width: size.optional(),
  height: size.optional(),
  shotId: z.uuid().optional()
});
const shotId = z.uuid().describe("From the latest screenshot; good for one action within 30 seconds");
const pixel = z.int().min(0).max(100_000).describe("Screenshot pixel, the page's CSS pixel");
const groupName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .optional()
  .describe(
    "Tab group title: short, descriptive, in the user's language (e.g. 收藏夹整理); later tabs reuse it"
  );
export const handoffInput = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list"), groupName }).strict(),
  z.object({ operation: z.literal("release") }).strict(),
  z
    .object({
      operation: z.literal("open"),
      groupName,
      url: z.url({ protocol: /^https?$/ }).max(8192),
      pageId: z.uuid().optional()
    })
    .strict(),
  z.object({ operation: z.literal("observe"), groupName, pageId: z.uuid() }).strict(),
  z.object({ operation: z.literal("show"), pageId: z.uuid() }).strict(),
  z
    .object({
      operation: z.literal("paste"),
      pageId: z.uuid(),
      text: z.string().min(1).max(65536),
      elementId: token.optional(),
      enter: z.boolean().optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal("click"),
      pageId: z.uuid(),
      elementId: token,
      button: z.enum(["left", "right"]).optional(),
      double: z.boolean().optional()
    })
    .strict(),
  z.object({ operation: z.literal("hover"), pageId: z.uuid(), elementId: token }).strict(),
  z.object({ operation: z.literal("screenshot"), pageId: z.uuid() }).strict(),
  z
    .object({
      operation: z.literal("click_at"),
      pageId: z.uuid(),
      shotId,
      x: pixel,
      y: pixel,
      button: z.enum(["left", "right"]).optional(),
      double: z.boolean().optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal("drag"),
      pageId: z.uuid(),
      shotId,
      x: pixel,
      y: pixel,
      toX: pixel,
      toY: pixel
    })
    .strict(),
  ...(["fill", "select"] as const).map((operation) =>
    z
      .object({
        operation: z.literal(operation),
        pageId: z.uuid(),
        elementId: token,
        value: z.string().max(16384)
      })
      .strict()
  ),
  ...pageInput(token, z.uuid())
]);
type Peer = {
  socket: Socket;
  pages: Map<string, z.infer<typeof pageSchema>>;
  ready: boolean;
  indexed: boolean;
  indexing: boolean;
  namedGroups?: boolean;
  readyAt: number;
  number: number;
  browser: string;
};
const disconnected = "此任务没有连上 Formicand 浏览器扩展。请查看扩展弹窗里的本机连接和任务停止状态。";
const failure = (text: string, dispatchStatus: "not_sent" | "unknown" = "not_sent") => ({
  ok: false,
  text,
  dispatchStatus
});

/** A receiver is advertised only while this Task requests the user's real browser. */
export class BrowserHandoff {
  private readonly peers = new Set<Peer>();
  private readonly sockets = new Set<Socket>();
  private readonly pending = new Map<
    string,
    {
      peer: Peer;
      cursorShown?: boolean;
      pageId?: string;
      done: (result: z.infer<typeof resultSchema>) => void;
    }
  >();
  private server?: Server;
  private opening?: Promise<void>;
  private closing?: Promise<void>;
  private file?: string;
  private needsExtensionUpdate = false;
  private nextConnection = 0;
  private active = false;
  private groupTitle?: string;
  private cursorSuppressed = false;
  private cursor?: {
    peer: Peer;
    pageId?: string;
    display?: ReturnType<typeof createBrowserCursor>;
  };
  private clearCursor(peer?: Peer, pageId?: string) {
    if (this.cursor && (!peer || this.cursor.peer === peer) && (!pageId || this.cursor.pageId === pageId)) {
      this.cursor.display?.close();
      this.cursor = undefined;
    }
  }
  setCursorSuppressed(suppressed: boolean) {
    this.cursorSuppressed = suppressed;
    if (suppressed) this.clearCursor();
    for (const peer of this.peers) {
      if (peer.ready && !peer.socket.destroyed)
        writeMessage(peer.socket, { type: "cursor-suppressed", suppressed });
    }
  }
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly label: string,
    private readonly scope = directory
  ) {}

  private async start() {
    this.active = true;
    this.needsExtensionUpdate = false;
    const id = randomUUID(),
      secret = randomBytes(32).toString("hex");
    const server = createServer((socket) => {
      this.sockets.add(socket);
      void this.accept(socket, secret)
        .catch((error: Error) => {
          if (
            this.active &&
            (error as NodeJS.ErrnoException).code !== "ECONNRESET" &&
            error.name !== "AbortError"
          )
            console.warn("浏览器接收连接异常", error.name);
        })
        .finally(() => this.sockets.delete(socket));
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    const address = server.address();
    if (!address || typeof address === "string") throw Error("浏览器接收端启动失败");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.file = join(this.directory, id + ".json");
    const temp = this.file + ".tmp";
    try {
      await writeFile(
        temp,
        JSON.stringify({
          id,
          taskKey: createHash("sha256")
            .update(this.scope + "\0" + this.label)
            .digest("hex"),
          label: this.label.slice(0, 80),
          pid: process.pid,
          port: address.port,
          secret
        }),
        { flag: "wx", mode: 0o600 }
      );
      await rename(temp, this.file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async accept(socket: Socket, secret: string) {
    const peer: Peer = {
      socket,
      number: ++this.nextConnection,
      browser: "Chrome",
      ready: false,
      indexed: false,
      indexing: false,
      readyAt: 0,
      pages: new Map()
    };
    const messages = readMessages(socket);
    const authTimer = setTimeout(() => socket.destroy(), 3000).unref();
    try {
      const first = await messages.next();
      if (first.done || first.value.type !== "authenticate" || typeof first.value.secret !== "string") return;
      const actual = Buffer.from(first.value.secret),
        expected = Buffer.from(secret);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return;
      clearTimeout(authTimer);
      this.peers.add(peer);
      writeMessage(socket, { type: "connected", protocol: 2, capabilities: ["indexed"] });
      for await (const msg of messages) {
        switch (msg.type) {
          case "client":
            if (msg.taskControls !== true) {
              this.needsExtensionUpdate = true;
              writeMessage(socket, {
                error: "请更新并重新加载 当前 Formicand 随附的浏览器扩展（支持 macOS 任务控制）"
              });
              return;
            }
            peer.namedGroups = msg.namedGroups === true;
            peer.browser = msg.browserName === "Edge" ? "Edge" : "Chrome";
            peer.ready = true;
            peer.readyAt = Date.now();
            peer.indexing = msg.indexComplete === true;
            writeMessage(socket, { type: "browser-ready", capabilities: ["indexed"] });
            if (this.cursorSuppressed) writeMessage(socket, { type: "cursor-suppressed", suppressed: true });
            break;
          case "tab": {
            const page = pageSchema.parse(msg);
            peer.pages.set(page.pageId, page);
            break;
          }
          case "indexed":
            peer.indexed = true;
            break;
          case "removed":
            if (typeof msg.pageId === "string") {
              peer.pages.delete(msg.pageId);
              this.clearCursor(peer, msg.pageId);
            }
            break;
          case "cursor":
          case "cursor-visibility": {
            if (!this.active) break;
            const bounds = cursorBounds.nullable().safeParse(msg.bounds);
            if (!bounds.success) break;
            if (msg.type === "cursor") {
              const pending = typeof msg.id === "string" && this.pending.get(msg.id);
              if (!pending || pending.peer !== peer || pending.cursorShown) break;
              pending.cursorShown = true;
              if (this.cursor?.peer !== peer) this.clearCursor();
              this.cursor = {
                peer,
                display: this.cursor?.display,
                pageId:
                  typeof msg.pageId === "string" && z.uuid().safeParse(msg.pageId).success
                    ? msg.pageId
                    : pending.pageId
              };
            } else if (this.cursor?.peer !== peer || !this.cursor.pageId || this.cursor.pageId !== msg.pageId)
              break;
            const owner = this.cursor;
            if (bounds.data && !this.cursorSuppressed) {
              owner.display ??= createBrowserCursor();
              owner.display?.show({ bounds: bounds.data, browser: peer.browser });
            } else {
              owner.display?.close();
              owner.display = undefined;
            }
            break;
          }
          case "reply": {
            const pending = typeof msg.id === "string" && this.pending.get(msg.id);
            if (pending && pending.peer === peer) pending.done(resultSchema.parse(msg.result));
            break;
          }
        }
      }
    } finally {
      clearTimeout(authTimer);
      socket.destroy();
      this.clearCursor(peer);
      this.peers.delete(peer);
      for (const p of this.pending.values())
        if (p.peer === peer) p.done(failure("浏览器连接中断，请重新观察", "unknown"));
    }
  }

  async run(input: z.infer<typeof handoffInput>, signal?: AbortSignal) {
    if (input.operation === "release") {
      await this.close();
      return { ok: true, released: true };
    }
    // Concurrent calls from one session run in order instead of failing.
    const turn = this.queue.then(() => this.runNext(input, signal));
    this.queue = turn.then(
      () => undefined,
      () => undefined
    );
    return turn;
  }

  private async runNext(
    input: Exclude<z.infer<typeof handoffInput>, { operation: "release" }>,
    signal?: AbortSignal
  ) {
    if (this.closing) return failure("浏览器任务正在释放连接，请稍后重试");
    signal?.throwIfAborted();
    if ("groupName" in input && input.groupName) {
      if (this.groupTitle && this.groupTitle !== input.groupName)
        return failure("此会话已有标签组名称，请沿用首次传入的 groupName 或省略此参数。");
      this.groupTitle = input.groupName;
    }
    this.opening ??= this.start();
    try {
      await this.opening;
    } catch (error) {
      await this.cleanup();
      throw error;
    }
    const deadline = Date.now() + 4500;
    const indexReady = (p: Peer) => p.ready && (p.indexing ? p.indexed : Date.now() - p.readyAt >= 200);
    while (this.active && Date.now() < deadline && (!this.peers.size || ![...this.peers].every(indexReady)))
      await delay(50, undefined, { signal });
    signal?.throwIfAborted();
    const peers = [...this.peers].filter((p) => p.ready);
    if (!this.active || !peers.length)
      return failure(
        this.needsExtensionUpdate
          ? "已连接的扩展缺少 macOS 任务控制功能。请在浏览器扩展管理页加载当前 Formicand 随附的 browser-extension 目录。"
          : disconnected
      );
    if (input.operation === "list")
      return {
        ok: true,
        transport: "extension",
        complete: peers.every((p) => p.indexed),
        pages: peers.flatMap((p) =>
          [...p.pages.values()].map((page) => ({
            ...page,
            browser: p.browser,
            connection: p.number
          }))
        )
      };
    const peer = input.pageId
      ? peers.find((p) => p.pages.has(input.pageId!))
      : peers.length === 1
        ? peers[0]
        : undefined;
    if (!peer)
      return failure("请选择本次 list 返回的页面；多个浏览器配置同时在线时，open 也需要 pageId 指定配置。");
    if (peer.namedGroups && !this.groupTitle)
      return failure("请在 list、open 或 observe 中传入本次任务的标签组名称 groupName。");
    const id = randomUUID();
    const result = await new Promise<z.infer<typeof resultSchema>>((resolve) => {
      const finish = (result: z.infer<typeof resultSchema>) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => {
        this.clearCursor(peer);
        peer.socket.destroy();
        finish(failure("浏览器操作中断，请先核对页面", "unknown"));
      };
      const timer = setTimeout(abort, 15_000).unref();
      this.pending.set(id, { peer, pageId: input.pageId, done: finish });
      signal?.addEventListener("abort", abort, { once: true });
      writeMessage(peer.socket, { type: "command", id, command: { ...input, groupName: this.groupTitle } });
    });
    // Chrome can acknowledge background navigation before its onUpdated tab record.
    if (input.operation === "open" && result.ok && result.pageId && !peer.pages.has(result.pageId))
      peer.pages.set(result.pageId, {
        pageId: result.pageId,
        title: "",
        origin: new URL(input.url).origin,
        url: input.url.slice(0, 4096)
      });
    return peer.namedGroups
      ? result
      : {
          ...result,
          extensionUpdate: "要使用 Agent 命名和随机组色，请重新加载 Formicand 扩展 0.4.4 或更新版本。"
        };
  }

  close() {
    this.clearCursor();
    this.active = false;
    this.closing ??= Promise.resolve(this.opening)
      .then(
        () => this.cleanup(),
        () => this.cleanup()
      )
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }

  private async cleanup() {
    this.groupTitle = undefined;
    this.cursorSuppressed = false;
    try {
      if (this.file) await rm(this.file, { force: true });
    } finally {
      this.file = undefined;
      for (const peer of this.peers)
        if (!peer.socket.destroyed) writeMessage(peer.socket, { type: "ended", reason: "released" });
      for (const socket of this.sockets) socket.end(() => socket.destroy());
      this.server?.close();
      this.server = undefined;
      this.opening = undefined;
    }
  }
}
