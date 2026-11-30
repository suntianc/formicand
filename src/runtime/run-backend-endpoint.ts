import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { processIsAlive } from "./process-identity.js";

/** A resident Main can follow its own backend without reading the host credential. */
export function runBackendEndpointPath(runtimeDir: string, backendId: string) {
  return join(runtimeDir, `run-endpoint-${encodeURIComponent(backendId)}.json`);
}

export async function runBackendUrl(
  launchUrl: string,
  endpoint = process.env.FORMICAND_RUN_BACKEND_ENDPOINT
) {
  if (!endpoint) return launchUrl;
  let address: { pid?: number; port?: number } | null;
  try {
    address = JSON.parse(await readFile(endpoint, "utf8"));
  } catch (cause) {
    throw new Error("暂时无法读取当前执行后端的地址", { cause });
  }
  if (
    !address ||
    typeof address.port !== "number" ||
    !Number.isInteger(address.port) ||
    address.port < 1 ||
    address.port > 65535 ||
    typeof address.pid !== "number" ||
    !processIsAlive(address.pid)
  )
    throw new Error("当前执行后端的地址无效或进程已退出");
  return `http://127.0.0.1:${address.port}`;
}
