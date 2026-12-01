import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { createServer, type Socket, type Server } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite } from "../storage/atomic-file.js";

const pageId = z.string().uuid();
const elementId = z.string().min(1).max(80);
export const handoffCommand = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list") }).strict(),
  z
    .object({
      operation: z.literal("open"),
      url: z
        .string()
        .url()
        .max(4096)
        .refine((value) => {
          const u = URL.parse(value);
          return u !== null && ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;
        }, "Expected a web URL without embedded credentials"),
      browserId: pageId.optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal("wait_for_handoff"),
      timeoutMs: z.number().int().min(1).max(120000).optional()
    })
    .strict(),
  z.object({ operation: z.literal("observe"), pageId }).strict(),
  z.object({ operation: z.literal("show"), pageId }).strict(),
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
        dispatchStatus: z.enum(["sent", "not_sent", "unknown"]),
        pageId: pageId.optional()
      })
      .strict()
  })
  .strict();
type Reply = z.infer<typeof replyMessage>["result"];
const version = z.string().regex(/^\d+(?:\.\d+){0,3}$/);
const tabMetadata = stateMessage
  .omit({ type: true })
  .extend({ pageId, url: z.string().url().max(2048).optional() });
const browserMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("browser"), paused: z.boolean() }).strict(),
  tabMetadata.extend({ type: z.literal("tab") }).strict(),
  z.object({ type: z.literal("removed"), pageId }).strict(),
  z.object({ type: z.literal("heartbeat") }).strict()
]);
type ListedTab = z.infer<typeof tabMetadata>;
type Page = {
  tabs?: Map<string, ListedTab>;
  version?: string;
  browserName?: string;
  id: string;
  socket: Socket;
  origin: string;
  title: string;
  // Older extensions can report a suspended grant. Keep honoring it until they reconnect.
  paused: boolean;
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
  private registrationUpdate: Promise<void> = Promise.resolve();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private disconnected = false;
  private readonly waiters = new Set<() => void>();
  private lastHeartbeatAt: string | null = null;
  private extensionVersion: string | null = null;
  constructor(
    private readonly directory: string,
    private label: string,
    private readonly workspace?: string
  ) {}
  get connectionLost(): boolean {
    return this.disconnected;
  }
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
      await this.register(this.label, true);
    } catch (error) {
      server.close();
      throw error;
    }
  }
  rename(label: string) {
    const update = async () => {
      if (this.closed || label === this.label) return;
      await this.register(label, false);
      this.label = label;
    };
    this.registrationUpdate = this.registrationUpdate.then(update, update);
    return this.registrationUpdate;
  }
  private register(label: string, exclusive: boolean) {
    return atomicWrite(
      join(this.directory, this.id + ".json"),
      JSON.stringify({
        automatic: true,
        label: label.slice(0, 160),
        key: this.key,
        pid: process.pid,
        startedAt: Math.round(Date.now() - process.uptime() * 1000),
        workspace: this.workspace
      }),
      { exclusive, mode: 0o600 }
    );
  }
  private accept(socket: Socket) {
    if (this.closed || this.sockets.size >= 16) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    let authenticated = false;
    let extensionVersion: string | undefined;
    let browserName: string | undefined;
    let page: Page | undefined;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      if (page) this.disconnectPeer(page);
    });
    receiveHandoffFrames(socket, (message) => {
      if (!authenticated) {
        const control = z
          .object({
            key: z.literal(this.key),
            operator: z.enum(["status", "end"]),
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
          if (held && operator === "end") {
            this.disconnectPeer(held);
            held.socket.end(handoffFrame({ type: "ended" }));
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
        socket.write(handoffFrame({ type: "connected", protocol: 2 }));
        return;
      }
      this.lastHeartbeatAt = new Date().toISOString();
      if (!page) {
        const client = z
          .object({ type: z.literal("client"), version, browserName: z.enum(["Edge", "Chrome"]).optional() })
          .strict()
          .safeParse(message);
        if (client.success) {
          extensionVersion = this.extensionVersion = client.data.version;
          browserName = client.data.browserName;
          return;
        }
      }
      const browser = browserMessage.safeParse(message);
      if (browser.success) {
        const data = browser.data;
        if (data.type === "browser") {
          if (!page) {
            page = {
              id: randomUUID(),
              socket,
              version: extensionVersion,
              browserName,
              origin: "",
              title: "浏览器 · 会话标签组",
              paused: data.paused,
              tabs: new Map()
            };
            this.peers.set(page.id, page);
            this.disconnected = false;
            socket.setTimeout(0);
            socket.write(handoffFrame({ type: "browser-ready" }));
          }
          if (!page.tabs) {
            socket.destroy();
            return;
          }
          page.paused = data.paused;
          if (page.paused) page.pending?.finish(uncertain);
        } else if (data.type === "heartbeat") {
          if (!page) socket.destroy();
        } else if (!page?.tabs) {
          socket.destroy();
        } else if (data.type === "removed") {
          page.tabs.delete(data.pageId);
        } else {
          const { pageId: id, paused, origin, title, url } = data;
          const u = new URL(origin);
          if (
            !["http:", "https:"].includes(u.protocol) ||
            u.origin !== origin ||
            (page.tabs.has(id) && page.tabs.get(id)?.origin !== origin) ||
            [...this.peers.values()].some((p) => p.id === id || (p !== page && p.tabs?.has(id)))
          ) {
            socket.destroy();
            return;
          }
          page.tabs.set(id, { pageId: id, paused, origin, title, ...(url ? { url } : {}) });
          this.notifyReady();
        }
        return;
      }
      const state = stateMessage.safeParse(message);
      if (state.success) {
        const { origin, title, paused } = state.data;
        const target = new URL(origin);
        if (
          !["http:", "https:"].includes(target.protocol) ||
          target.origin !== origin ||
          (page && (page.tabs || page.origin !== origin))
        ) {
          socket.destroy();
          return;
        }
        if (!page) {
          page = { id: randomUUID(), socket, version: extensionVersion, origin, title, paused };
          this.peers.set(page.id, page);
          this.disconnected = false;
          socket.setTimeout(0);
        } else {
          page.title = title;
          page.paused = paused;
          if (paused) page.pending?.finish(uncertain);
        }
        this.notifyReady();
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
  private disconnectPeer(page: Page) {
    if (!this.peers.delete(page.id)) return;
    page.pending?.finish(uncertain);
    if (!this.peers.size) {
      this.disconnected = true;
      for (const wake of this.waiters) wake();
    }
  }
  private listPages() {
    return Array.from(this.peers.values(), (p) => ({
      pageId: p.id,
      origin: p.origin,
      title: p.title,
      paused: p.paused
    }));
  }
  private modelPages(): ListedTab[] {
    return [...this.peers.values()].flatMap((p) => {
      const paused = p.paused;
      return p.tabs
        ? [...p.tabs.values()].map((t) => ({
            ...t,
            ...(p.browserName ? { browserId: p.id } : {}),
            paused: paused || t.paused
          }))
        : [{ pageId: p.id, origin: p.origin, title: p.title, paused }];
    });
  }
  private notifyReady() {
    if (this.waiters.size && this.modelPages().some((p) => !p.paused))
      for (const wake of this.waiters) wake();
  }
  private async status() {
    const recent = await readFile(join(this.directory, "..", "extension-contact.json"), "utf8")
      .then((raw) =>
        z
          .object({ version, seenAt: z.string().datetime(), selected: pageId.nullable() })
          .parse(JSON.parse(raw))
      )
      .catch((error: unknown) => {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" ||
          error instanceof SyntaxError ||
          error instanceof z.ZodError
        )
          return null;
        throw error;
      });
    const pages = this.modelPages();
    const extensionConnected = this.peers.size > 0;
    const nativeHostInstalled =
      existsSync(join(this.directory, "..", "native-host.json")) ||
      existsSync(join(this.directory, "..", "FormicandBrowserHost.exe"));
    const status = pages.some((p) => !p.paused)
      ? "ready"
      : pages.length
        ? "paused"
        : extensionConnected
          ? "no_web_tabs"
          : this.disconnected
            ? "disconnected"
            : recent
              ? "connecting"
              : "no_extension_contact";
    const hints = {
      ready: "",
      paused: "旧版浏览器扩展已暂停，请更新扩展或结束控制。",
      no_web_tabs: "浏览器已连接，可以用 open 在会话组内后台打开目标网址。",
      disconnected: "浏览器已断开。下次使用浏览器时，通过 list 重新连接并取得新的页面标识。",
      connecting: "请确认浏览器正在运行，且 Formicand 扩展已开启自动连接。",
      no_extension_contact: "请确认已安装本机连接程序、已启用 Formicand 浏览器扩展并允许访问目标网站。"
    };
    return {
      pages,
      browsers: [...this.peers.values()]
        .filter((p) => p.browserName && p.tabs)
        .map((p) => ({ browserId: p.id, name: p.browserName, paused: p.paused })),
      receiver: this.label,
      status,
      nativeHostInstalled,
      extensionConnected,
      extensionVersion:
        [...this.peers.values()].find((p) => p.version)?.version ?? recent?.version ?? this.extensionVersion,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastExtensionContactAt: recent?.seenAt ?? null,
      ...(status !== "ready" ? { hint: hints[status] } : {})
    };
  }
  private wait(timeout: number, signal?: AbortSignal) {
    if (this.closed || this.modelPages().some((p) => !p.paused)) return;
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      const timer = setTimeout(wake, timeout);
      this.waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }
  execute(command: Command, signal?: AbortSignal) {
    if (command.operation === "list" || command.operation === "wait_for_handoff")
      return this.executeNow(command, signal);
    // Concurrent page operations from one session run in order instead of failing.
    const turn = this.queue.then(() => this.executeNow(command, signal));
    this.queue = turn.then(
      () => undefined,
      () => undefined
    );
    return turn;
  }
  private async executeNow(command: Command, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.start();
    signal?.throwIfAborted();
    if (command.operation === "wait_for_handoff") await this.wait(command.timeoutMs ?? 60000, signal);
    if (
      (command.operation === "list" || command.operation === "open") &&
      !this.peers.size &&
      !this.disconnected &&
      existsSync(join(this.directory, "..", "native-host.json"))
    )
      await this.wait(3000, signal);
    signal?.throwIfAborted();
    if (command.operation === "list" || command.operation === "wait_for_handoff") return this.status();
    let page: Page | undefined;
    if (command.operation === "open") {
      const profiles = [...this.peers.values()].filter(
        (p) => p.tabs && p.browserName && (!command.browserId || p.id === command.browserId)
      );
      if (profiles.length !== 1)
        throw Error(
          profiles.length
            ? "多个浏览器已连接，请从 list 选择 browserId"
            : "尚无支持后台开页的浏览器，请使用 list 检查连接"
        );
      page = profiles[0];
    } else {
      page = [...this.peers.values()].find((p) =>
        p.tabs ? p.tabs.has(command.pageId) : p.id === command.pageId
      );
    }
    if (!page || this.closed) throw new Error("标签页标识已失效，请重新 list 并 observe 后再操作");
    if (page.paused || (command.operation !== "open" && page.tabs?.get(command.pageId)?.paused))
      throw new Error("旧版浏览器扩展已暂停，请更新扩展或结束控制。");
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
    for (const wake of this.waiters) wake();
    await Promise.allSettled([this.starting, this.registrationUpdate]);
    for (const socket of this.sockets) socket.destroy();
    if (this.server?.listening) await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    await unlink(join(this.directory, this.id + ".json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
