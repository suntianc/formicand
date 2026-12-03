import { runBackendUrl } from "../../../dist/src/runtime/run-backend-endpoint.js";

/**
 * A JSON call to the backend that launched this Main, as the settings page
 * would make it: a GET when there is no body. Throws with the backend's own
 * message when it refuses. Undefined when no backend launched this Main.
 */
export function backendRequest():
  | ((path: string, body: unknown, signal: AbortSignal | undefined) => Promise<Record<string, unknown>>)
  | undefined {
  const configured = process.env.FORMICAND_DASHBOARD_URL;
  if (!configured) return undefined;
  const launchUrl: string = configured;
  return async (path, body, signal) => {
    const response = await fetch(new URL(path, await runBackendUrl(launchUrl)), {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      ...(signal ? { signal } : {}),
      headers: {
        "content-type": "application/json",
        ...(process.env.FORMICAND_API_TOKEN ? { "x-formicand-token": process.env.FORMICAND_API_TOKEN } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok)
      throw new Error(typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`);
    return payload;
  };
}
