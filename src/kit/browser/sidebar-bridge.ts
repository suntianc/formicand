import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  browserHandoffDirectory,
  windowsBrowserHandoffHome,
  supportsWindowsBrowserHandoff
} from "./handoff-locations.js";
import { messageObject, readMessages, writeMessage } from "./browser-handoff-wire.js";

const navigation = z.object({
  profile: z.uuid(),
  action: z.enum(["locate", "continue", "new"]),
  taskId: z.string().regex(/^task_[a-f0-9-]{36}$/),
  source: z
    .object({
      url: z
        .string()
        .max(4096)
        .refine((s) => {
          if (!URL.canParse(s)) return false;
          const url = new URL(s);
          return /^https?:$/.test(url.protocol) && !url.username && !url.password;
        }),
      tabId: z.int().nonnegative(),
      quote: z.string().max(600).optional()
    })
    .optional()
});
const request = z.object({ type: z.literal("request"), requestId: z.uuid(), payload: messageObject });
const reply = z.object({
  type: z.literal("result"),
  requestId: z.uuid(),
  status: z.enum(["located", "opened", "changed", "unavailable", "continued", "panelClosed"])
});
type Result = z.infer<typeof reply>["status"];
type Pending = { socket: Socket; finish: (result: Result) => void };

function matches(key: string, provided: unknown) {
  return (
    typeof provided === "string" &&
    Buffer.byteLength(provided) === key.length &&
    timingSafeEqual(Buffer.from(key), Buffer.from(provided))
  );
}

type SidebarOptions = {
  directory?: string;
  windows?: boolean;
  backendId: string;
  request: (profile: string, payload: Record<string, unknown>, backendId: string) => Promise<unknown>;
};

/** Separate from Task receivers: the panel can initiate a conversation, but
 * can never obtain the desktop's credential or forward an arbitrary HTTP path. */
export async function startBrowserSidebar(options: SidebarOptions) {
  const windows = options.windows ?? supportsWindowsBrowserHandoff;
  const home = windowsBrowserHandoffHome();
  const directory =
    options.directory ?? (windows && home ? join(home, "sessions") : browserHandoffDirectory());
  if (!directory) throw new Error("当前平台不支持浏览器侧栏");
  let backendId = options.backendId;
  const id = randomUUID();
  const key = windows ? randomUUID() : randomBytes(32).toString("hex");
  const label =
    hostname()
      .replace(/\.local$/i, "")
      .slice(0, 80) || "Formicand";
  const sockets = new Set<Socket>();
  const profiles = new Map<string, Socket>();
  const pending = new Map<string, Pending>();
  const path = join(directory, "sidebar-" + id + ".json");

  async function serve(socket: Socket) {
    const messages = readMessages(socket);
    const first = await messages.next();
    if (first.done || !matches(key, windows ? first.value.key : first.value.secret)) return;
    const second = await messages.next();
    if (second.done || second.value.type !== "hello") return;
    const profile = z.uuid().parse(second.value.profile);
    const endpoint = backendId;
    profiles.get(profile)?.destroy();
    profiles.set(profile, socket);
    socket.setTimeout(0);
    writeMessage(socket, { type: "ready", name: label, backendId: endpoint });
    let inFlight = 0;
    async function respond(requestId: string, payload: Record<string, unknown>) {
      let response: Record<string, unknown>;
      try {
        const data = await options.request(profile, payload, endpoint);
        if (Buffer.byteLength(JSON.stringify(data)) > 990_000) throw new Error("内容较长，请在桌面端打开");
        response = { type: "response", requestId, data };
      } catch (error) {
        response = {
          type: "response",
          requestId,
          error: error instanceof Error ? error.message.slice(0, 400) : "请求失败"
        };
      }
      if (!socket.destroyed) writeMessage(socket, response);
    }
    for await (const frame of messages) {
      if (frame.type === "result") {
        const { requestId, status } = reply.parse(frame);
        const waiting = pending.get(requestId);
        if (waiting?.socket === socket) waiting.finish(status);
        continue;
      }
      const { requestId, payload } = request.parse(frame);
      if (inFlight >= 8) {
        writeMessage(socket, { type: "response", requestId, error: "请求过多，请稍后再试" });
        continue;
      }
      inFlight++;
      void respond(requestId, payload)
        .catch((error: unknown) => {
          console.warn("浏览器侧栏响应失败", error instanceof Error ? error.name : "invalid response");
          socket.destroy();
        })
        .finally(() => {
          inFlight--;
        });
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    socket.once("close", () => {
      sockets.delete(socket);
      for (const [profile, current] of profiles) if (current === socket) profiles.delete(profile);
      for (const item of pending.values()) if (item.socket === socket) item.finish("unavailable");
    });
    void serve(socket)
      .catch((error: unknown) => {
        if (!socket.destroyed)
          console.warn("浏览器侧栏连接已关闭", error instanceof Error ? error.name : "invalid frame");
      })
      .finally(() => socket.destroy());
  });
  server.maxConnections = 32;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (windows) server.listen("\\\\.\\pipe\\formicand-browser-" + id);
  else server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  const registration = windows
    ? {
        automatic: false,
        label,
        key,
        pid: process.pid,
        startedAt: Math.round(Date.now() - process.uptime() * 1000)
      }
    : {
        id,
        label,
        taskKey: randomBytes(32).toString("hex"),
        pid: process.pid,
        secret: key,
        port: address && typeof address !== "string" ? address.port : undefined
      };
  try {
    await writeFile(path + ".tmp", JSON.stringify(registration), { flag: "wx", mode: 0o600 });
    await rename(path + ".tmp", path);
  } catch (error) {
    server.close();
    await rm(path + ".tmp", { force: true });
    throw error;
  }
  return {
    // A pipe belongs to one local backend. A switch requires a new hello,
    // so an already queued message can never enter the other backend.
    useBackend(next: string) {
      if (backendId === next) return;
      backendId = next;
      for (const socket of sockets) socket.destroy();
    },
    async navigate(input: unknown): Promise<Result> {
      const { profile, ...action } = navigation.parse(input);
      if (action.action === "locate" && !action.source?.quote) return "unavailable";
      const socket = profiles.get(profile);
      if (!socket || socket.destroyed) return "unavailable";
      const requestId = randomUUID();
      return new Promise((resolve) => {
        const finish = (status: Result) => {
          clearTimeout(timer);
          pending.delete(requestId);
          resolve(status);
        };
        const timer = setTimeout(() => finish("unavailable"), 18000);
        pending.set(requestId, { socket, finish });
        writeMessage(socket, { type: "navigate", requestId, ...action });
      });
    },
    async close() {
      server.close();
      for (const socket of sockets) socket.destroy();
      await rm(path, { force: true });
    }
  };
}
