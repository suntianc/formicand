import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { processIsAlive } from "./process-identity.js";

/** A resident Main can follow its own backend without reading the host credential. */
export function runBackendEndpointPath(runtimeDir: string, backendId: string) {
  return join(runtimeDir, `run-endpoint-${encodeURIComponent(backendId)}.json`);
}

/** The backend's address is missing or points at a process that has exited: it is restarting or gone. */
export class BackendAddressUnavailable extends Error {}

export async function runBackendUrl(
  launchUrl: string,
  endpoint = process.env.FORMICAND_RUN_BACKEND_ENDPOINT
) {
  if (!endpoint) return launchUrl;
  let address: { pid?: number; port?: number } | null;
  try {
    address = JSON.parse(await readFile(endpoint, "utf8"));
  } catch (cause) {
    throw new BackendAddressUnavailable("暂时无法读取当前执行后端的地址", { cause });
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
    throw new BackendAddressUnavailable("当前执行后端的地址无效或进程已退出");
  return `http://127.0.0.1:${address.port}`;
}

/** How long a call waits for a backend that is restarting before it gives up. */
const RECONNECT_MS = 15_000;

/** A request that never reached the backend: sending it again cannot repeat its effect. */
function unreached(error: unknown): boolean {
  return (error as { cause?: { code?: unknown } }).cause?.code === "ECONNREFUSED";
}

/**
 * A request to this run's backend at its current address. A resident Main
 * outlives a backend restart, which moves the port; the request follows the
 * new address and waits out the restart instead of failing on the old one.
 */
export async function fetchRunBackend(
  launchUrl: string,
  path: string,
  init: Omit<RequestInit, "signal">,
  options: { timeoutMs: number; signal?: AbortSignal; reconnectMs?: number }
): Promise<Response> {
  const deadline = Date.now() + (options.reconnectMs ?? RECONNECT_MS);
  for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
    let failure: unknown;
    try {
      const origin = await runBackendUrl(launchUrl);
      const timeout = AbortSignal.timeout(options.timeoutMs);
      return await fetch(new URL(path, origin), {
        ...init,
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      });
    } catch (error) {
      if (!unreached(error) && !(error instanceof BackendAddressUnavailable)) throw error;
      failure = error;
    }
    if (options.signal?.aborted || Date.now() + delay > deadline)
      throw new Error(
        `连不上本机后台，等了 ${Math.round((options.reconnectMs ?? RECONNECT_MS) / 1000)} 秒仍未恢复`,
        {
          cause: failure
        }
      );
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
