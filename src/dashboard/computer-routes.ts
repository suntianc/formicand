import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, responseSignal, sendJson } from "./http.js";
import { ComputerUse, ComputerUseError } from "../gui/computer-use.js";

/** Business clients consume existing grants and can pause or release them. */
export async function handleComputerRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  computer: ComputerUse,
  locateTask: (id: string) => Promise<unknown>,
  hostRequest?: (input: unknown) => Promise<unknown>
): Promise<boolean> {
  if (url.pathname === "/api/computer/access" && request.method === "GET") {
    sendJson(response, 200, computer.access());
    return true;
  }
  if (url.pathname === "/api/computer/status" && request.method === "GET") {
    const status = await computer.status(responseSignal(response));
    if (!response.destroyed) sendJson(response, 200, status);
    return true;
  }
  const match = url.pathname.match(
    /^\/api\/tasks\/([^/]+)\/computer(?:\/(observe|act|wait|pause|end|preview|discover|open-app|select|release))?$/
  );
  if (!match) return false;
  const taskId = decodeURIComponent(match[1]);
  const epoch = computer.requestEpoch(taskId);
  await locateTask(taskId);
  const operation = match[2];
  if (!operation && request.method === "GET") {
    sendJson(response, 200, { session: computer.current(taskId), access: computer.access(taskId) });
    return true;
  }
  if (operation === "preview" && request.method === "GET") {
    sendJson(response, 200, { preview: computer.preview(taskId) });
    return true;
  }
  if (request.method !== "POST" || !operation) throw new HttpError(405, "method not allowed");
  const body = await readJsonBody(request, 64 * 1024);
  const signal = responseSignal(response);
  try {
    if (operation === "pause" || operation === "end") {
      if (operation === "pause" && computer.automaticWindowAccess)
        throw new ComputerUseError(400, "此主机使用自动窗口访问");
      if (operation === "pause") {
        if (hostRequest) await hostRequest({ operation: "pause" });
        else computer.takeOver();
      } else computer.stop(taskId, "ended");
      sendJson(response, 200, { session: computer.current(taskId) });
    } else if (operation === "discover") {
      computer.assertRequestEpoch(taskId, epoch);
      sendJson(response, 200, await computer.discover(taskId, signal));
    } else if (operation === "open-app") {
      computer.assertRequestEpoch(taskId, epoch);
      sendJson(response, 200, await computer.openApp(taskId, body.app, body.activate, signal));
    } else if (operation === "select") {
      computer.assertRequestEpoch(taskId, epoch);
      if (
        !Number.isSafeInteger(body.pid) ||
        Number(body.pid) <= 0 ||
        !Number.isSafeInteger(body.windowId) ||
        Number(body.windowId) <= 0 ||
        (body.mode !== "observe" && body.mode !== "control")
      )
        throw new ComputerUseError(400, "窗口选择参数不合法");
      sendJson(response, 200, {
        session: await computer.select(taskId, Number(body.pid), Number(body.windowId), body.mode, signal)
      });
    } else {
      if (typeof body.sessionId !== "string") throw new ComputerUseError(400, "需要当前会话 ID");
      if (operation === "release")
        sendJson(response, 200, { session: computer.release(taskId, body.sessionId) });
      else if (operation === "preview")
        sendJson(response, 200, {
          preview: await computer.refreshPreview(taskId, body.sessionId, signal)
        });
      else if (operation === "observe")
        sendJson(
          response,
          200,
          await computer.observe(taskId, body.sessionId, signal, body.maxElements, body.cursor)
        );
      else if (operation === "wait") {
        if (body.timeoutMs !== undefined && typeof body.timeoutMs !== "number")
          throw new ComputerUseError(400, "timeoutMs 必须是整数");
        sendJson(
          response,
          200,
          await computer.wait(taskId, body.sessionId, body.condition, body.timeoutMs, signal)
        );
      } else {
        const observationId = typeof body.observationId === "string" ? body.observationId : undefined;
        if (
          observationId === undefined &&
          (body.observationId !== undefined ||
            !body.action ||
            typeof body.action !== "object" ||
            !("type" in body.action) ||
            body.action.type !== "restore")
        )
          throw new ComputerUseError(400, "需要最近观察 ID");
        if (body.observeAfter !== undefined && typeof body.observeAfter !== "boolean")
          throw new ComputerUseError(400, "observeAfter 必须是布尔值");
        sendJson(
          response,
          200,
          await computer.act(
            taskId,
            body.sessionId,
            observationId,
            body.action,
            signal,
            body.observeAfter === true
          )
        );
      }
    }
  } catch (error) {
    if (error instanceof ComputerUseError) {
      sendJson(response, error.status, {
        error: error.message,
        ...(error.status === 403 ? { authorizationRequired: !computer.automaticWindowAccess } : {}),
        errorCode: error.errorCode,
        dispatchStatus: error.dispatchStatus,
        requiresObservation: error.requiresObservation
      });
      return true;
    }
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      const metadata = error as Error & {
        errorCode?: string;
        dispatchStatus?: string;
        requiresObservation?: boolean;
      };
      if (!response.destroyed)
        sendJson(response, error.name === "TimeoutError" ? 408 : 409, {
          error: error.message,
          errorCode: metadata.errorCode || (error.name === "TimeoutError" ? "driver_timeout" : "cancelled"),
          dispatchStatus: metadata.dispatchStatus || "not_sent",
          requiresObservation: metadata.requiresObservation ?? operation === "act"
        });
      return true;
    }
    throw error;
  }
  return true;
}
