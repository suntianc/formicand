import { Worker } from "node:worker_threads";
import { RequestInputError } from "../request-input-error.js";

// A document may need its original bytes plus a decoder heap. One job at a time
// per process bounds peak memory. A fresh worker releases even a stalled decoder.
let available = Promise.resolve();

export function parseInWorker<Result>(url: URL, request: unknown, failure: string): Promise<Result> {
  const result = available.then(async () => {
    const worker = new Worker(url, {
      execArgv: [],
      workerData: request,
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Result>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("附件读取超时，请用其他应用打开。")), 30_000);
        worker.once("message", (message: { value: Result } | { notice: string }) => {
          if ("notice" in message) reject(new RequestInputError(message.notice));
          else resolve(message.value);
        });
        worker.once("error", (error) => {
          console.warn(failure, error);
          reject(new Error(failure));
        });
        worker.once("exit", () => reject(new Error(failure)));
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });
  available = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}
