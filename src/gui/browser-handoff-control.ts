import { readdir, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { windowsBrowserHandoffHome } from "../platform/windows-browser-handoff.js";
import { handoffFrame, handoffPipe, receiveHandoffFrames } from "./browser-handoff.js";

export class EndedHandoffError extends Error {}
const record = z.object({ key: z.string().uuid(), workspace: z.string() });
const pages = z.object({
  pages: z.array(
    z.object({ pageId: z.string().uuid(), title: z.string(), origin: z.string(), paused: z.boolean() })
  )
});
export type HandoffControl = { operation: "status" } | { operation: "pause" | "end"; pageId: string };
type ListedPages = z.infer<typeof pages>["pages"];

async function askReceiver(id: string, key: string, command: HandoffControl): Promise<ListedPages> {
  const response = await new Promise<unknown>((accept, reject) => {
    const socket = createConnection(handoffPipe(id));
    socket.setTimeout(1200, () => socket.destroy(new Error("浏览器交接接收端未响应")));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("标签页交接已结束")));
    socket.once("connect", () =>
      socket.write(
        handoffFrame({
          key,
          operator: command.operation,
          ...("pageId" in command ? { pageId: command.pageId } : {})
        })
      )
    );
    receiveHandoffFrames(socket, (message) => {
      accept(message);
      socket.destroy();
    });
  });
  if (z.object({ error: z.string() }).safeParse(response).success)
    throw new EndedHandoffError("标签页交接已结束");
  return pages.parse(response).pages;
}
export async function controlHandedTabs(
  taskId: string,
  workspace: () => Promise<string>,
  command: HandoffControl,
  home = windowsBrowserHandoffHome()
): Promise<ListedPages> {
  if (!home) return [];
  const directory = join(home, "sessions");
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let target: string | undefined;
  const result: ListedPages = [];
  for (const file of files) {
    if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
    const raw = await readFile(join(directory, file), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (!raw) continue;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    const info = record.safeParse(data);
    if (!info.success || basename(info.data.workspace) !== taskId) continue;
    target ??= resolve(await workspace()).toLowerCase();
    if (resolve(info.data.workspace).toLowerCase() !== target) continue;
    const id = file.slice(0, -5);
    const listed = await askReceiver(id, info.data.key, { operation: "status" }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return [];
        throw error;
      }
    );
    if (command.operation !== "status" && listed.some((p) => p.pageId === command.pageId))
      return askReceiver(id, info.data.key, command);
    result.push(...listed);
  }
  if (command.operation !== "status") throw new EndedHandoffError("标签页交接已结束");
  return result;
}
