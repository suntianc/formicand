import { createConnection } from "node:net";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { watch } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { processIsAlive } from "../process-alive.js";
import { extensionOrigins, readMessages, receiverSchema, writeMessage } from "./browser-handoff-wire.js";

async function receiver(directory: string, id: string, sidebar = false) {
  if (!z.uuid().safeParse(id).success) throw Error("无效的浏览器会话");
  const name = (sidebar ? "sidebar-" : "") + id + ".json";
  const record = receiverSchema.parse(JSON.parse(await readFile(join(directory, name), "utf8")));
  if (record.id !== id || !processIsAlive(record.pid)) throw Error("浏览器会话已结束");
  return record;
}

/** One Chrome-owned stdio process per profile watcher or per Task connection. */
export async function runNativeHost(directory: string) {
  const messages = readMessages(process.stdin);
  const first = await messages.next();
  if (first.done) return;
  const hello = first.value;
  if (hello.type === "watch") {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let prior = "",
      version = 0;
    async function publish() {
      const current = ++version;
      const names = await readdir(directory);
      const files = names.filter((name) => name.endsWith(".json"));
      const rows = await Promise.allSettled(
        files
          .filter((name) => !name.startsWith("sidebar-"))
          .map((name) => receiver(directory, name.slice(0, -5)))
      );
      const panels =
        hello.sidebars === true
          ? await Promise.allSettled(
              files
                .filter((name) => name.startsWith("sidebar-"))
                .map((name) => receiver(directory, name.slice(8, -5), true))
            )
          : [];
      const sidebars = panels.flatMap((r) => (r.status === "fulfilled" ? [r.value.id] : [])).sort();
      const tasks = rows.flatMap((r) =>
        r.status === "fulfilled" ? [{ id: r.value.id, label: r.value.label, taskKey: r.value.taskKey }] : []
      );
      tasks.sort((a, b) => a.id.localeCompare(b.id));
      const update = { type: "receivers", tasks, ...(hello.sidebars === true ? { sidebars } : {}) };
      const signature = JSON.stringify(update);
      if (current === version && signature !== prior) {
        writeMessage(process.stdout, update);
        prior = signature;
      }
    }
    const refresh = () => {
      void publish().catch((error: Error) => process.stdin.destroy(error));
    };
    const watcher = watch(directory, refresh);
    watcher.on("error", (error) => process.stdin.destroy(error));
    const timer = setInterval(refresh, 15_000).unref();
    try {
      await publish();
      for await (const _message of messages) throw Error("无效的发现消息");
    } finally {
      clearInterval(timer);
      watcher.close();
    }
    return;
  }
  if ((hello.type !== "connect" && hello.type !== "sidebar") || typeof hello.id !== "string")
    throw Error("无效的浏览器握手");
  const task = await receiver(directory, hello.id, hello.type === "sidebar");
  const socket = createConnection({ host: "127.0.0.1", port: task.port });
  socket.on("error", (error) => process.stdin.destroy(error));
  socket.once("close", () => process.stdin.destroy());
  socket.pipe(process.stdout, { end: false });
  writeMessage(socket, { type: "authenticate", secret: task.secret });
  try {
    for await (const msg of messages) writeMessage(socket, msg);
  } finally {
    socket.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!extensionOrigins.includes(process.argv[3]) || !process.argv[2]) process.exitCode = 1;
  else
    runNativeHost(process.argv[2]).catch((error: Error) => {
      process.stderr.write("Browser host: " + error.name + "\n");
      process.exitCode = 1;
    });
}
