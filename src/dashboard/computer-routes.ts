import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, responseSignal, sendJson } from "./http.js";
import { ComputerUseError, type ComputerUse } from "../kit/computer/computer-use.js";
import {
  COMPUTER_OPERATIONS,
  computerFailure,
  runComputerOperation
} from "../kit/computer/computer-requests.js";

/** Tasks select, use and release windows while a desktop host is connected. */
export async function handleComputerRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  computer: ComputerUse,
  locateTask: (id: string) => Promise<unknown>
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
    /^\/api\/tasks\/([^/]+)\/computer(?:\/(observe|act|wait|preview|discover|open-app|select|release))?$/
  );
  if (!match) return false;
  const taskId = decodeURIComponent(match[1]);
  const epoch = computer.requestEpoch(taskId);
  await locateTask(taskId);
  const operation = COMPUTER_OPERATIONS.find((name) => name === match[2]);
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
    sendJson(response, 200, await runComputerOperation(computer, taskId, operation, body, signal, epoch));
  } catch (error) {
    const failure = computerFailure(error, operation);
    if (!failure) throw error;
    // A cancelled or timed-out request whose caller already left gets no reply.
    if (error instanceof ComputerUseError || !response.destroyed)
      sendJson(response, failure.status, failure.body);
  }
  return true;
}
