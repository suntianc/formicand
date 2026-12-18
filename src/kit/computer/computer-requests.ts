import { actionOptions } from "./computer-after.js";
import { ComputerUse, ComputerUseError, type ComputerRequestEpoch } from "./computer-use.js";

/** What the computer tools ask the desktop owner for, whatever carries the request. */
export const COMPUTER_OPERATIONS = [
  "observe",
  "act",
  "wait",
  "preview",
  "discover",
  "open-app",
  "select",
  "release"
] as const;
export type ComputerOperation = (typeof COMPUTER_OPERATIONS)[number];

type Body = Record<string, unknown>;

/**
 * Runs one posted computer operation for a Task. The epoch is taken before the body is read, so a
 * release while the request was arriving refuses it.
 */
export async function runComputerOperation(
  computer: ComputerUse,
  taskId: string,
  operation: ComputerOperation,
  body: Body,
  signal: AbortSignal,
  epoch: ComputerRequestEpoch
): Promise<unknown> {
  if (operation === "discover") {
    computer.assertRequestEpoch(taskId, epoch);
    return computer.discover(taskId, signal);
  }
  if (operation === "open-app") {
    computer.assertRequestEpoch(taskId, epoch);
    return computer.openApp(taskId, body.app, body.activate, signal);
  }
  if (operation === "select") {
    computer.assertRequestEpoch(taskId, epoch);
    if (
      (body.expectedSessionId !== undefined &&
        (typeof body.expectedSessionId !== "string" || !body.expectedSessionId.trim())) ||
      !Number.isSafeInteger(body.pid) ||
      Number(body.pid) <= 0 ||
      !Number.isSafeInteger(body.windowId) ||
      Number(body.windowId) <= 0 ||
      (body.mode !== "observe" && body.mode !== "control")
    )
      throw new ComputerUseError(400, "窗口选择参数不合法");
    return {
      actionProtocol: 1,
      session: await computer.select(
        taskId,
        Number(body.pid),
        Number(body.windowId),
        body.mode,
        signal,
        body.expectedSessionId
      )
    };
  }
  if (typeof body.sessionId !== "string") throw new ComputerUseError(400, "需要当前会话 ID");
  if (operation === "release") return { session: computer.release(taskId, body.sessionId) };
  if (operation === "preview")
    return { preview: await computer.refreshPreview(taskId, body.sessionId, signal) };
  if (operation === "observe")
    return computer.observe(taskId, body.sessionId, signal, body.maxElements, body.cursor);
  if (operation === "wait") {
    if (body.timeoutMs !== undefined && typeof body.timeoutMs !== "number")
      throw new ComputerUseError(400, "timeoutMs 必须是整数");
    return computer.wait(taskId, body.sessionId, body.condition, body.timeoutMs, signal);
  }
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
  const options = actionOptions(body);
  return computer.act(
    taskId,
    body.sessionId,
    observationId,
    body.action,
    signal,
    body.observeAfter === true,
    options
  );
}

/**
 * The status and body that report a failed operation to the tool, so it can tell whether input went
 * out. Errors that are not computer failures, cancellations or timeouts stay with the caller.
 */
export function computerFailure(
  error: unknown,
  operation: ComputerOperation | undefined
): { status: number; body: Body } | undefined {
  if (error instanceof ComputerUseError)
    return {
      status: error.status,
      body: {
        error: error.message,
        errorCode: error.errorCode,
        dispatchStatus: error.dispatchStatus,
        requiresObservation: error.requiresObservation,
        ...(error.parts && { parts: error.parts })
      }
    };
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    const metadata = error as Error & {
      errorCode?: string;
      dispatchStatus?: string;
      requiresObservation?: boolean;
    };
    return {
      status: error.name === "TimeoutError" ? 408 : 409,
      body: {
        error: error.message,
        errorCode: metadata.errorCode || (error.name === "TimeoutError" ? "driver_timeout" : "cancelled"),
        dispatchStatus: metadata.dispatchStatus || "not_sent",
        requiresObservation: metadata.requiresObservation ?? operation === "act"
      }
    };
  }
  return undefined;
}
