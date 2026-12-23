import type { IncomingMessage, ServerResponse } from "node:http";
import type { Updater } from "../kit/install/updater.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { LocalPrincipal } from "./local-access.js";

/** What keeps an installed server edition current; the desktop app updates itself from its window. */
export type SelfUpdate = Pick<Updater, "open" | "status" | "check" | "install" | "setAuto" | "close">;

/**
 * `/api/self-update`: the server edition's version. Only the host credential
 * reaches it, as putting a version in place restarts this backend.
 */
export async function handleSelfUpdateRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  update: SelfUpdate | undefined,
  principal: LocalPrincipal
): Promise<boolean> {
  if (!/^\/api\/self-update(?:\/(?:check|install))?$/.test(url.pathname)) return false;
  if (principal.kind !== "host")
    throw new HttpError(403, "只能在这台机器上用 formicand 命令更新", "host_credential_required");
  if (!update) throw new HttpError(404, "这个后台由桌面版 Formicand 更新", "self_update_unavailable");
  response.setHeader("cache-control", "no-store");
  const route = `${request.method ?? ""} ${url.pathname}`;
  if (route === "GET /api/self-update") sendJson(response, 200, update.status());
  else if (route === "PUT /api/self-update") {
    const { auto } = await readJsonBody(request, 1024);
    if (typeof auto !== "boolean") throw new HttpError(400, "auto 须是 true 或 false");
    sendJson(response, 200, await update.setAuto(auto));
  } else if (route === "POST /api/self-update/check") sendJson(response, 200, await update.check());
  else if (route === "POST /api/self-update/install") sendJson(response, 200, await update.install());
  else throw new HttpError(405, "method not allowed");
  return true;
}
