import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { DashboardRoutePorts } from "./routes.js";
import { LOCAL_PROGRAMS } from "../local-agents/selection.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

const program = z.enum(LOCAL_PROGRAMS);
const login = z.strictObject({ program });
const refresh = z.strictObject({ program: program.optional() });
const save = z.strictObject({ program, settings: z.unknown() });

export async function handleLocalProgramRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  { localPrograms: programs, access }: Pick<DashboardRoutePorts, "localPrograms" | "access">
): Promise<boolean> {
  if (!programs || !url.pathname.startsWith("/api/local-programs")) return false;
  // A running work item must not redirect future launches to its own executable or open a terminal.
  if (
    (url.pathname === "/api/local-programs/login" || url.pathname === "/api/local-programs/settings") &&
    access.isRunRequest(request)
  )
    throw new HttpError(403, "请在客户端修改本机程序设置或登录");
  const body = async <T>(schema: z.ZodType<T>) => {
    if (request.method !== "POST") throw new HttpError(405, "method not allowed");
    if (url.search) throw new HttpError(400, "本机程序操作不接受查询参数");
    const parsed = schema.safeParse(await readJsonBody(request, 128 * 1024));
    if (!parsed.success) throw new HttpError(400, "本机程序请求参数不合法");
    return parsed.data;
  };
  response.setHeader("cache-control", "no-store");
  switch (url.pathname) {
    case "/api/local-programs":
      if (request.method !== "GET") throw new HttpError(405, "method not allowed");
      sendJson(response, 200, programs.status());
      return true;
    case "/api/local-programs/refresh":
      sendJson(response, 200, programs.refresh((await body(refresh)).program));
      return true;
    case "/api/local-programs/settings": {
      const input = await body(save);
      sendJson(response, 200, await programs.save(input.program, input.settings));
      return true;
    }
    case "/api/local-programs/login":
      sendJson(response, 200, await programs.login((await body(login)).program));
      return true;
    default:
      return false;
  }
}
