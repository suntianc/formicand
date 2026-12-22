import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { createServer, type Socket, type Server } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { observationChanged, watchObservation } from "./observation-change.js";
import {
  checkPageCommand,
  desiredChecked,
  identityFields,
  negotiatedPageCapabilities,
  observationResult,
  observeFields,
  pageCapabilities,
  validClick,
  refineObservation,
  withSourceTextDefault,
  type PageCapability
} from "./browser-observation.js";
import { replaceFile } from "../replace-file.js";
import { expectDownload, handoffMedia, pageInput } from "./browser-handoff-input.js";
import {
  readUploads,
  saveHandoffDownload,
  writeUploadParts,
  type HandoffFiles
} from "./browser-handoff-files.js";
import { maxHandoffFrameBytes, writeMessage } from "./browser-handoff-wire.js";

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
  z
    .object({ operation: z.literal("observe"), pageId, ...observeFields })
    .strict()
    .superRefine(refineObservation),
  z.object({ operation: z.literal("show"), pageId }).strict(),
  z
    .object({
      operation: z.literal("click"),
      pageId,
      elementId,
      button: z.enum(["left", "right"]).optional(),
      double: z.boolean().optional(),
      expectDownload,
      desiredChecked
    })
    .strict()
    .refine(validClick, "指定状态只支持单次左键点击"),
  z.object({ operation: z.literal("hover"), pageId, elementId }).strict(),
  ...pageInput(elementId, pageId),
  z.object({ operation: z.literal("fill"), pageId, elementId, value: z.string().max(4000) }).strict(),
  z.object({ operation: z.literal("select"), pageId, elementId, value: z.string().max(512) }).strict(),
  z
    .object({
      operation: z.literal("paste"),
      pageId,
      text: z.string().min(1).max(65536),
      elementId: elementId.optional(),
      enter: z.boolean().optional()
    })
    .strict()
]);
type Command = z.infer<typeof handoffCommand>;
const replyMessage = z
  .object({
    type: z.literal("reply"),
    id: z.string().uuid(),
    result: z
      .object({
        ok: z.boolean(),
        text: z.string().max(30000),
        dispatchStatus: z.enum(["sent", "not_sent", "unknown"]),
        pageId: pageId.optional(),
        ...handoffMedia,
        ...observationResult
      })
      .strict()
  })
  .strict();
type Reply = z.infer<typeof replyMessage>["result"];
const version = z.string().regex(/^\d+(?:\.\d+){0,3}$/);
const tabMetadata = z.object({
  ...identityFields,
  pageId,
  origin: z.string().url().max(2048),
  title: z.string().max(256),
  url: z.string().url().max(2048).optional()
});
const browserMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("browser") }).strict(),
  tabMetadata.extend({ type: z.literal("tab") }).strict(),
  z.object({ type: z.literal("removed"), pageId }).strict(),
  z.object({ type: z.literal("observation-changed"), id: z.uuid() }).strict(),
  z.object({ type: z.literal("heartbeat") }).strict()
]);
type ListedTab = z.infer<typeof tabMetadata>;
type Page = {
  capabilities: PageCapability[];
  tabs: Map<string, ListedTab>;
  version?: string;
  browserName?: string;
  id: string;
  socket: Socket;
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
// The key frame is tiny, so an unauthenticated pipe client cannot make the backend hold megabytes.
const helloFrameBytes = 1024;
/** `limit` is read at each frame header, so a connection can raise it once trusted. */
export function receiveHandoffFrames(socket: Socket, limit: () => number, receive: (value: unknown) => void) {
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let frame: Buffer | undefined;
  let received = 0;
  socket.on("data", (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length && !socket.destroyed) {
      if (!frame) {
        const count = chunk.copy(header, headerBytes, offset, offset + 4 - headerBytes);
        offset += count;
        headerBytes += count;
        if (headerBytes < 4) return;
        const size = header.readUInt32LE();
        if (!size || size > limit()) {
          socket.destroy();
          return;
        }
        frame = Buffer.allocUnsafe(size);
        headerBytes = 0;
      }
      const count = chunk.copy(frame, received, offset, offset + frame.length - received);
      offset += count;
      received += count;
      if (received < frame.length) return;
      try {
        receive(JSON.parse(frame.toString("utf8")));
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error("Invalid handoff frame"));
        return;
      }
      received = 0;
      frame = undefined;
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
    private readonly workspace?: string,
    private readonly files?: HandoffFiles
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
    return replaceFile(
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
    let capabilities: PageCapability[] = [];
    let browserName: string | undefined;
    let page: Page | undefined;
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      this.sockets.delete(socket);
      if (page) this.disconnectPeer(page);
    });
    const limit = () => (authenticated ? maxHandoffFrameBytes : helloFrameBytes);
    receiveHandoffFrames(socket, limit, (message) => {
      if (!authenticated) {
        const hello = z
          .object({ key: z.literal(this.key) })
          .strict()
          .safeParse(message);
        if (!hello.success) {
          socket.destroy();
          return;
        }
        authenticated = true;
        socket.write(handoffFrame({ type: "connected", protocol: 2, capabilities: pageCapabilities }));
        return;
      }
      this.lastHeartbeatAt = new Date().toISOString();
      if (!page) {
        const client = z
          .object({
            type: z.literal("client"),
            version,
            capabilities: z.array(z.string().max(64)).max(32).optional(),
            browserName: z.enum(["Edge", "Chrome"]).optional()
          })
          .strict()
          .safeParse(message);
        if (client.success) {
          extensionVersion = this.extensionVersion = client.data.version;
          browserName = client.data.browserName;
          capabilities = negotiatedPageCapabilities(client.data.capabilities);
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
              tabs: new Map(),
              capabilities
            };
            this.peers.set(page.id, page);
            this.disconnected = false;
            socket.setTimeout(0);
            socket.write(
              handoffFrame({ type: "browser-ready", ...(capabilities.length && { capabilities }) })
            );
          }
        } else if (!page) {
          socket.destroy();
        } else if (data.type === "observation-changed") {
          if (page.capabilities.includes("observeChanges")) observationChanged(socket, data.id);
        } else if (data.type === "removed") {
          page.tabs.delete(data.pageId);
        } else if (data.type === "tab") {
          const { type: _type, ...tab } = data;
          const { pageId: id, origin } = tab;
          const u = new URL(origin);
          if (
            !["http:", "https:"].includes(u.protocol) ||
            u.origin !== origin ||
            (page.tabs.has(id) && page.tabs.get(id)?.origin !== origin) ||
            [...this.peers.values()].some((p) => p.id === id || (p !== page && p.tabs.has(id)))
          ) {
            socket.destroy();
            return;
          }
          page.tabs.set(id, tab);
          this.notifyReady();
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
  private disconnectPeer(page: Page) {
    if (!this.peers.delete(page.id)) return;
    page.pending?.finish(uncertain);
    if (!this.peers.size) {
      this.disconnected = true;
      for (const wake of this.waiters) wake();
    }
  }
  private modelPages() {
    return [...this.peers.values()].flatMap((p) =>
      [...p.tabs.values()].map((t) => ({
        ...t,
        pageKind: t.pageKind ?? "unknown",
        ...(p.browserName ? { browserId: p.id } : {})
      }))
    );
  }
  private notifyReady() {
    if (this.waiters.size && this.modelPages().length) for (const wake of this.waiters) wake();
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
    const status = pages.length
      ? "ready"
      : extensionConnected
        ? "no_web_tabs"
        : this.disconnected
          ? "disconnected"
          : recent
            ? "connecting"
            : "no_extension_contact";
    const hints = {
      ready: "",
      no_web_tabs: "浏览器已连接，可以用 open 在会话组内后台打开目标网址。",
      disconnected: "浏览器已断开。下次使用浏览器时，通过 list 重新连接并取得新的页面标识。",
      connecting: "请确认浏览器正在运行，且 Formicand 扩展已开启自动连接。",
      no_extension_contact: "请确认已安装本机连接程序、已启用 Formicand 浏览器扩展并允许访问目标网站。"
    };
    return {
      pages,
      browsers: [...this.peers.values()]
        .filter((p) => p.browserName)
        .map((p) => ({ browserId: p.id, name: p.browserName, capabilities: p.capabilities })),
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
    if (this.closed || this.modelPages().length) return;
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
        (p) => p.browserName && (!command.browserId || p.id === command.browserId)
      );
      if (profiles.length !== 1)
        throw Error(
          profiles.length
            ? "多个浏览器已连接，请从 list 选择 browserId"
            : "尚无支持后台开页的浏览器，请使用 list 检查连接"
        );
      page = profiles[0];
    } else {
      page = [...this.peers.values()].find((p) => p.tabs.has(command.pageId));
    }
    if (!page || this.closed) throw new Error("标签页标识已失效，请重新 list 并 observe 后再操作");
    if (page.pending) throw new Error("此页仍有操作执行中");
    const denied = checkPageCommand(command, page.capabilities, page.tabs);
    if (denied) return denied;
    const uploads = command.operation === "upload" ? await readUploads(this.files, command.paths) : undefined;
    signal?.throwIfAborted();
    if (page.socket.destroyed) throw Error("浏览器连接中断，请重新观察");
    const expectFile = "expectDownload" in command && command.expectDownload === true;
    const startedAt = Date.now();
    const result = await new Promise<Reply>((resolve) => {
      const id = randomUUID();
      // An outstanding write may have reached the page. End this grant on cancellation.
      const stop = () => {
        page.socket.destroy();
        finish(uncertain);
      };
      const timer = setTimeout(stop, uploads || expectFile ? 45_000 : 12_000);
      const finish = (reply: Reply) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        delete page.pending;
        resolve(reply);
      };
      page.pending = { id, finish };
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const input =
          command.operation === "upload" && uploads
            ? writeUploadParts(page.socket, id, command, uploads)
            : withSourceTextDefault(command);
        writeMessage(page.socket, {
          type: "command",
          id,
          ...(command.operation === "observe" &&
            !command.target &&
            !command.cursor &&
            !command.query?.read &&
            watchObservation(page.socket, id, command.pageId, page.capabilities)),
          command: input
        });
      } catch (error) {
        if (error instanceof Error && error.message === "浏览器消息过长")
          finish({ ok: false, text: error.message, dispatchStatus: "not_sent" });
        else stop();
      }
    });
    if (result.ok && result.download) {
      if (!expectFile)
        return { ok: false, text: "此操作没有请求下载文件", dispatchStatus: "unknown" } as const;
      const { download, ...reply } = result;
      return saveHandoffDownload(this.files, page.socket, reply, download, startedAt, signal);
    }
    if (command.operation === "observe" && !page.capabilities.includes("pageIdentity"))
      return { ...result, pageKind: "unknown" };
    return result;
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
