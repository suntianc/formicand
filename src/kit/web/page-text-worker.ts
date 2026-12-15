import { parentPort } from "node:worker_threads";
import { mainText } from "./page-text.js";

/** One page's main text, worked out away from the thread that asked; see page-text.ts. */
const port = parentPort;
if (!port) throw new Error("page-text-worker 只能在工作线程里运行");
port.once("message", (request: { html: string; url: string; maxChars: number }) => {
  mainText(request.html, request.url, request.maxChars).then(
    (page) => port.postMessage({ page }),
    (error: unknown) => port.postMessage({ error: error instanceof Error ? error.message : String(error) })
  );
});
