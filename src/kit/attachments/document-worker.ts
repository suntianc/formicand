import { parentPort, workerData } from "node:worker_threads";
import { FormatError, readArchive, type ArchiveRequest } from "./archive.js";
import { readOffice, type OfficeRequest } from "./office.js";
import { SourceError } from "./source.js";
import { RequestInputError } from "../request-input-error.js";

if (!parentPort) throw new Error("文档解析只能在工作线程里运行");
const request: ArchiveRequest | OfficeRequest = workerData;
try {
  const value = "zip" in request ? await readArchive(request) : await readOffice(request);
  parentPort.postMessage({ value });
} catch (error) {
  // Decoder libraries use plain Errors for malformed input. Preserve host
  // failures (for example a missing WASM file) for the worker error handler.
  if (
    !(error instanceof Error) ||
    ("code" in error && /^(?:E[A-Z]+$|ERR_MODULE_|ERR_WORKER_)/.test(String(error.code)))
  )
    throw error;
  const notice =
    error instanceof FormatError || error instanceof SourceError || error instanceof RequestInputError
      ? error.message
      : "zip" in request
        ? "压缩文件损坏或格式不正确。"
        : "文档损坏或格式不正确，无法解析。";
  parentPort.postMessage({ notice });
}
