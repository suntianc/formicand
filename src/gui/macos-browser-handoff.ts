import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { readMessages, writeMessage } from "./browser-handoff-wire.js";
import { pageInput } from "./browser-handoff-input.js";
import { saveTaskDownload } from "./task-download.js";

const token = z.string().min(1).max(180);
const size = z.int().min(1).max(100_000);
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
  shotId: z.uuid().optional(),
  download: z
    .object({ downloadId: z.int().min(0), path: z.string().min(1).max(8192), filename: z.string().max(1024) })
    .strict()
    .optional()
});
const shotId = z.uuid().describe("From the latest screenshot; good for one action within 30 seconds");
const pixel = z.int().min(0).max(100_000).describe("Screenshot pixel, the page's CSS pixel");
const expectDownload = z
  .boolean()
  .optional()
  .describe("Wait for the file this click downloads and save it to the Task instead of the user's Downloads");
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
      double: z.boolean().optional(),
      expectDownload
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
      double: z.boolean().optional(),
      expectDownload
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
  z
    .object({
      operation: z.literal("upload"),
      pageId: z.uuid(),
      elementId: token.describe("The file field or the button that opens the file chooser"),
      paths: z
        .array(z.string().min(1).max(4096))
        .min(1)
        .max(10)
        .describe("Files in the project or Task folder")
    })
    .strict(),
  z
    .object({
      operation: z.literal("dialog"),
      pageId: z.uuid(),
      accept: z.boolean().describe("OK or Cancel on the page's alert, confirm, prompt or leave-page dialog"),
      text: z.string().max(4096).optional().describe("Answer to a prompt dialog")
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
// Chrome takes at most 1 MB per message toward the extension, so file contents go in parts.
const partBytes = 510 * 1024;
const maxUploadBytes = 20 * 1024 * 1024;
const mimeTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"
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
  setCursorSuppressed(suppressed: boolean) {
    this.cursorSuppressed = suppressed;
    for (const peer of this.peers) {
      if (peer.ready && !peer.socket.destroyed)
        writeMessage(peer.socket, { type: "cursor-suppressed", suppressed });
    }
  }
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly label: string,
    private readonly scope = directory,
    /** The Task folder downloads go to, and the folders uploads may read from. */
    private readonly files?: { task: string; roots: string[] }
  ) {}

  private async readUploads(paths: string[]) {
    if (!this.files) throw Error("此会话不支持上传文件");
    const roots = await Promise.all(this.files.roots.map((root) => realpath(root)));
    let total = 0;
    const files: { name: string; type: string; data: Buffer }[] = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw Error("上传路径必须是绝对路径：" + path);
      const real = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") throw Error("找不到文件：" + path);
        throw error;
      });
      if (!roots.some((root) => real.startsWith(root + sep)))
        throw Error("只能上传项目或任务目录里的文件：" + path);
      const info = await stat(real);
      if (!info.isFile()) throw Error("不是文件：" + path);
      total += info.size;
      if (total > maxUploadBytes) throw Error("上传文件合计不能超过 20MB");
      files.push({
        name: basename(real),
        type: mimeTypes[extname(real).toLowerCase()] ?? "",
        data: await readFile(real)
      });
    }
    return files;
  }

  private async saveDownload(
    peer: Peer,
    download: NonNullable<z.infer<typeof resultSchema>["download"]>,
    startedAt: number,
    signal?: AbortSignal
  ) {
    if (!this.files) throw Error("此会话不支持保存下载");
    if (!isAbsolute(download.path)) throw Error("下载路径无效");
    // Only a file Chrome wrote for this command, never an older one at the reported path.
    if ((await stat(download.path)).mtimeMs < startedAt - 2000) throw Error("下载文件早于本次操作");
    const saved = await saveTaskDownload(
      this.files.task,
      download.path,
      download.filename,
      signal ?? new AbortController().signal
    );
    // The Task keeps the copy; the user's Downloads folder does not keep the Agent's file.
    if (!peer.socket.destroyed)
      writeMessage(peer.socket, { type: "download-saved", downloadId: download.downloadId });
    return saved;
  }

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
            if (typeof msg.pageId === "string") peer.pages.delete(msg.pageId);
            break;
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
    const uploads = input.operation === "upload" ? await this.readUploads(input.paths) : undefined;
    const slow = uploads !== undefined || ("expectDownload" in input && input.expectDownload === true);
    const startedAt = Date.now();
    const id = randomUUID();
    const result = await new Promise<z.infer<typeof resultSchema>>((resolve) => {
      const finish = (result: z.infer<typeof resultSchema>) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => {
        peer.socket.destroy();
        finish(failure("浏览器操作中断，请先核对页面", "unknown"));
      };
      const timer = setTimeout(abort, slow ? 45_000 : 15_000).unref();
      this.pending.set(id, { peer, done: finish });
      signal?.addEventListener("abort", abort, { once: true });
      for (const [file, upload] of (uploads ?? []).entries())
        for (let at = 0; at < upload.data.length; at += partBytes)
          writeMessage(peer.socket, {
            type: "file-part",
            id,
            file,
            data: upload.data.subarray(at, at + partBytes).toString("base64")
          });
      const command =
        input.operation === "upload" && uploads
          ? {
              operation: input.operation,
              pageId: input.pageId,
              elementId: input.elementId,
              files: uploads.map((f) => ({ name: f.name, type: f.type, size: f.data.length }))
            }
          : input;
      writeMessage(peer.socket, { type: "command", id, command: { ...command, groupName: this.groupTitle } });
    });
    if (result.ok && result.download) {
      try {
        const download = await this.saveDownload(peer, result.download, startedAt, signal);
        return { ...result, text: "已下载并保存到任务目录", download };
      } catch (error) {
        return failure(
          "文件已下载到浏览器的下载目录，但没能存进任务目录：" +
            (error instanceof Error ? error.message : String(error)),
          "unknown"
        );
      }
    }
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
