import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createComputerPlatform } from "../src/kit/computer/computer-platform.js";
import {
  COMPUTER_OPERATIONS,
  computerFailure,
  runComputerOperation
} from "../src/kit/computer/computer-requests.js";
import { ComputerUse, type ComputerDriver } from "../src/kit/computer/computer-use.js";

/** The brain is the one caller; window sessions are held in its name. */
export const BRAIN_TASK = "brain";

/** On Linux, computer-use-linux (agent-sh) from PATH operates the desktop session. */
const LINUX_COMMAND = "computer-use-linux";

/** The app folder, whose dist/src/gui holds the native window helpers built with it. */
const APP_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * The service owns the desktop, as Formicand's backend does: window sessions
 * and the native helpers outlive a brain restart, and the system permissions
 * belong to the program that runs the service.
 */
export function openComputer(home: string, driver?: ComputerDriver): ComputerUse {
  const computer = new ComputerUse(
    driver ??
      createComputerPlatform(
        APP_ROOT,
        undefined,
        undefined,
        undefined,
        join(home, "cua-driver"),
        LINUX_COMMAND
      ).driver
  );
  // Nothing else has to connect first: the service runs on the desktop it operates.
  computer.connect(true);
  return computer;
}

const COMPUTER_PATH = /^\/computer(?:\/([a-z-]+))?$/;

/** An aborted signal once the caller hangs up before the answer is written. */
function hangUp(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  response.once("close", () => {
    if (!response.writableFinished) controller.abort();
  });
  return controller.signal;
}

/**
 * The brain's computer tools: GET /computer reads its window session,
 * GET /computer/status the desktop, and POST /computer/<operation> runs one
 * operation. Returns false for any other path.
 */
export async function handleComputer(
  computer: ComputerUse,
  request: IncomingMessage,
  response: ServerResponse,
  readBody: () => Promise<Record<string, unknown>>,
  reply: (status: number, body: unknown) => void
): Promise<boolean> {
  const match = COMPUTER_PATH.exec(request.url ?? "");
  if (!match) return false;
  // A bare /computer names no operation.
  const [, name = ""] = match;
  const signal = hangUp(response);
  if (request.method === "GET" && name === "")
    reply(200, { session: computer.current(BRAIN_TASK), access: computer.access(BRAIN_TASK) });
  else if (request.method === "GET" && name === "status") {
    const status = await computer.status(signal);
    if (!signal.aborted) reply(200, status);
  } else {
    const operation = COMPUTER_OPERATIONS.find((known) => known === name);
    if (request.method !== "POST" || !operation) {
      reply(404, { error: "没有这个接口" });
      return true;
    }
    const epoch = computer.requestEpoch(BRAIN_TASK);
    const body = await readBody();
    try {
      reply(200, await runComputerOperation(computer, BRAIN_TASK, operation, body, signal, epoch));
    } catch (error) {
      const failure = computerFailure(error, operation);
      if (!failure) throw error;
      if (!response.destroyed) reply(failure.status, failure.body);
    }
  }
  return true;
}
