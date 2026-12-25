import { setTimeout as delay } from "node:timers/promises";
import { computerAction, ComputerUseError } from "./computer-action.js";
import { checkBudget, type AfterAction } from "./computer-after.js";
import { waitForObservation } from "./computer-wait.js";
import { DEFAULT_AX_ELEMENTS, waitConditionMet } from "./accessibility.js";
import type { ComputerDriver, ComputerFrame, ComputerWindow } from "./computer-driver.js";
import type { ComputerObservations, ComputerSession } from "./computer-observation.js";
import { blockedWindowReason } from "./window-blocklist.js";
export function abortAfterDispatch(signal: AbortSignal): never {
  const reason = signal.reason as Error;
  if (reason instanceof ComputerUseError)
    throw new ComputerUseError(reason.status, reason.message, reason.errorCode, "sent", true);
  throw Object.assign(reason, {
    errorCode: reason.name === "TimeoutError" ? "driver_timeout" : "cancelled",
    dispatchStatus: "sent",
    requiresObservation: true
  });
}
// Following a new window is a convenience. A failed window listing never blocks
// or fails the action itself; the agent can still discover windows.
async function windowIds(driver: ComputerDriver, session: { target: ComputerWindow }, signal: AbortSignal) {
  try {
    const { windows } = await driver.status(signal, true);
    return new Set(windows.filter((w) => w.pid === session.target.pid).map((w) => w.windowId));
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}
/** Windows of the target application that appeared after an action. */
async function openedWindows(
  driver: ComputerDriver,
  session: { target: ComputerWindow },
  before: Set<number>,
  signal: AbortSignal
) {
  try {
    const { windows } = await driver.status(signal, true);
    return windows.filter(
      (w) =>
        w.pid === session.target.pid &&
        w.windowId !== session.target.windowId &&
        !before.has(w.windowId) &&
        // A console the app opens is off limits even though it shares the app's process.
        !blockedWindowReason(w)
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}
class WindowChange extends Error {
  constructor(readonly opened?: ComputerWindow[]) {
    super(opened ? "window_changed" : "window_discovery_failed");
  }
}

type Action = ReturnType<typeof computerAction>;
type Observed = NonNullable<ComputerSession["observation"]>;
type Receipt = Awaited<ReturnType<ComputerDriver["act"]>>;

interface Dispatch {
  action: Action;
  observationId: string | undefined;
  observeAfter: boolean;
  after?: AfterAction;
  deadline?: number;
  operationDeadline: number;
  driver: ComputerDriver;
  observations: ComputerObservations;
  clock: () => number;
  record: (operation: string, outcome: string) => void;
}

/** Bring the window back with the one-time credential its last observation gave. */
async function restoreWindow(
  session: ComputerSession,
  combined: AbortSignal,
  { observationId, driver, record }: Dispatch,
  restoreId: string
) {
  if (!driver.restore) throw new ComputerUseError(409, "此驱动不支持显式还原", "unsupported_action");
  if (observationId !== undefined || !session.restoreId || restoreId !== session.restoreId)
    throw new ComputerUseError(409, "还原凭据已过期，请重新检查窗口状态", "stale_restore", "not_sent", true);
  session.restoreId = undefined;
  session.observation = undefined;
  session.preview = undefined;
  try {
    await driver.restore(session.target, combined);
  } catch (error) {
    if (error instanceof ComputerUseError) throw error;
    throw new ComputerUseError(502, "还原投递状态未知", "driver_failed", "unknown", true);
  }
  record("restore", "dispatched");
  return {
    completed: true,
    dispatched: true,
    dispatchStatus: "sent" as const,
    effectVerified: false,
    requiresObservation: true
  };
}

/** Refuse what the observation cannot support, before anything reaches the window. */
function checkAction(action: Action, observed: Observed, driver: ComputerDriver, expired: boolean) {
  if (expired && (driver.exclusiveDesktop || !("elementId" in action)))
    throw new ComputerUseError(
      409,
      "窗口观察结果已超过 30 秒，请重新观察后再操作",
      "stale_observation",
      "not_sent",
      true
    );
  const pointing = "x" in action;
  if (
    (pointing && observed.coordinateClick === false) ||
    (action.type === "type" && observed.textInput === false)
  )
    throw new ComputerUseError(409, "当前窗口观察不支持此动作，请检查 actionTypes", "unsupported_action");
  const pressed = action.type === "key" || action.type === "type" ? action.keys : undefined;
  if (
    pressed &&
    observed.supportedKeys !== undefined &&
    (pressed.length !== 1 || !observed.supportedKeys.includes(pressed[0]))
  )
    throw new ComputerUseError(409, "请使用当前观察 supportedKeys 中的单个按键", "unsupported_key");
  if (
    pointing &&
    (action.x >= observed.width ||
      action.y >= observed.height ||
      (action.type === "drag" && (action.toX >= observed.width || action.toY >= observed.height)))
  )
    throw new ComputerUseError(400, "坐标超出观察图像");
}

/**
 * The control an action names, as the driver knows it. One from an observation
 * over 30 seconds old is looked up again and must be exactly as it was.
 */
async function resolveElement(
  session: ComputerSession,
  combined: AbortSignal,
  action: Extract<Action, { elementId: string }>,
  observed: Observed,
  observations: ComputerObservations,
  expired: boolean
): Promise<{ nativeAction: Action; dispatchFrame: ComputerFrame }> {
  const element = observed.accessibility?.elements.find(
    (value) => (value.ref ?? value.elementId) === action.elementId
  );
  if (!element)
    throw new ComputerUseError(
      409,
      "最近一次观察里没有这个控件，请重新观察",
      "stale_element",
      "not_sent",
      true
    );
  if (!element.enabled || !element.actions.includes(action.type))
    throw new ComputerUseError(
      409,
      "控件未启用或不支持此辅助功能动作",
      "element_unavailable",
      "not_sent",
      true
    );
  const nativeAction = { ...action, elementId: element.elementId };
  if (!expired) return { nativeAction, dispatchFrame: observed };
  session.observation = undefined;
  const fresh = await observations.captureFrame(session, combined, observed.limit, observed.start);
  const match = fresh.accessibility?.elements.find((candidate) => candidate.elementId === element.elementId);
  if (
    !match ||
    match.identity !== element.identity ||
    match.fingerprint !== element.fingerprint ||
    !match.enabled ||
    !match.actions.includes(action.type) ||
    fresh.frame.x !== observed.frame.x ||
    fresh.frame.y !== observed.frame.y ||
    fresh.frame.width !== observed.frame.width ||
    fresh.frame.height !== observed.frame.height
  )
    throw new ComputerUseError(
      409,
      "重新观察后窗口或控件已变化，请重新选择控件",
      "stale_element",
      "not_sent",
      true
    );
  return { nativeAction, dispatchFrame: fresh };
}

/** Deliver one input, and say how sure it is that the window received it. */
async function sendInput(
  session: ComputerSession,
  combined: AbortSignal,
  nativeAction: Action,
  dispatchFrame: ComputerFrame,
  { driver, record }: Dispatch
): Promise<Receipt> {
  try {
    if (nativeAction.type === "type" && nativeAction.keys) {
      const { keys, ...typed } = nativeAction;
      await driver.act(session.target, typed, dispatchFrame, combined);
      record("type", "dispatched");
      if (combined.aborted)
        throw new ComputerUseError(409, "文字已输入，已停止后续按键", "cancelled", "sent", true, {
          type: "sent",
          key: "not_sent"
        });
      try {
        return await driver.act(session.target, { type: "key", keys }, dispatchFrame, combined);
      } catch (error) {
        // The text is already in the target; only the trailing key is uncertain.
        throw new ComputerUseError(
          error instanceof ComputerUseError ? error.status : 502,
          (error instanceof Error ? error.message : "按键投递状态未知") + "（文字已输入，按键未确认）",
          error instanceof ComputerUseError ? error.errorCode : "driver_failed",
          "sent",
          true,
          { type: "sent", key: error instanceof ComputerUseError ? error.dispatchStatus : "unknown" }
        );
      }
    }
    return await driver.act(session.target, nativeAction, dispatchFrame, combined);
  } catch (error) {
    if (error instanceof ComputerUseError) throw error;
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      Object.assign(error, {
        errorCode: error.name === "AbortError" ? "cancelled" : "driver_timeout",
        dispatchStatus: "unknown",
        requiresObservation: true
      });
      throw error;
    }
    throw new ComputerUseError(
      502,
      error instanceof Error ? error.message : "输入投递状态未知",
      "driver_failed",
      "unknown",
      true
    );
  }
}

/** Wait for the page state the caller expects, and say whether the action can have caused it. */
async function waitForCondition(
  session: ComputerSession,
  combined: AbortSignal,
  after: Extract<AfterAction, { kind: "condition" }>,
  timeoutMs: number,
  {
    observed,
    dispatchFrame,
    sameWindow
  }: { observed: Observed; dispatchFrame: ComputerFrame; sameWindow: (signal: AbortSignal) => Promise<void> },
  { observations, record }: Dispatch
) {
  const { condition } = after;
  const tree = dispatchFrame.accessibility;
  const complete = !observed.start && tree?.available && !tree.truncated && !tree.incomplete && !tree.next;
  const wasPresent = waitConditionMet(
    dispatchFrame,
    condition.state === "absent" ? { ...condition, state: "present" } : condition
  );
  const preexisting = condition.state === "absent" ? !wasPresent && complete : wasPresent;
  const waited = await waitForObservation(
    session,
    combined,
    condition,
    timeoutMs,
    observations,
    (outcome) => record("wait", outcome),
    sameWindow
  );
  await sameWindow(combined);
  const reason =
    waited.status === "timeout"
      ? waited.timeoutReason
      : preexisting
        ? "preexisting"
        : !complete && !wasPresent
          ? "incomplete_baseline"
          : undefined;
  const status = waited.status === "timeout" ? "timeout" : reason ? "unavailable" : "condition_met";
  // Evidence from an unsuccessful postcondition is read-only.
  if (status !== "condition_met") session.observation = undefined;
  return {
    check: { kind: after.kind, status, waitedMs: waited.waitedMs, ...(reason && { reason }) },
    observation: waited.observation,
    requiresObservation: status !== "condition_met"
  };
}

export async function dispatchComputerAction(
  session: ComputerSession,
  combined: AbortSignal,
  dispatch: Dispatch
) {
  const {
    action,
    observationId,
    observeAfter,
    after,
    deadline,
    operationDeadline,
    driver,
    observations,
    clock,
    record
  } = dispatch;
  if (session.mode !== "control") throw new ComputerUseError(403, "当前会话只允许观察");
  if (driver.actionTypes && !driver.actionTypes.includes(action.type))
    throw new ComputerUseError(409, "此驱动不支持该动作，请选择可用动作或交给用户", "unsupported_action");
  if (action.type === "restore") return restoreWindow(session, combined, dispatch, action.restoreId);
  const observed = session.observation;
  if (!observed || observed.observationId !== observationId)
    throw new ComputerUseError(
      409,
      "观察结果已被使用或替换，请使用最近一次窗口观察",
      "stale_observation",
      "not_sent",
      true
    );
  const expired = clock() - observed.at > 30_000;
  checkAction(action, observed, driver, expired);
  const { nativeAction, dispatchFrame } =
    "elementId" in action
      ? await resolveElement(session, combined, action, observed, observations, expired)
      : { nativeAction: action, dispatchFrame: observed };
  // Every input consumes its observation, even when delivery fails: retrying
  // an uncertain click or keystroke must never duplicate a physical effect.
  session.observation = undefined;
  // Check the same application throughout the wait so a late popup cannot
  // turn a stale match in the old window into a success.
  const watchWindows =
    observeAfter && (action.type !== "type" || !!action.keys?.length || after?.kind === "condition");
  const before = watchWindows ? await windowIds(driver, session, combined) : undefined;
  combined.throwIfAborted();
  checkBudget(deadline, after);
  const receipt = await sendInput(session, combined, nativeAction, dispatchFrame, dispatch);
  record(nativeAction.type === "type" && nativeAction.keys ? "key" : action.type, "dispatched");
  if (combined.aborted) abortAfterDispatch(combined);
  // completed is retained for existing HTTP consumers; it only acknowledges dispatch.
  const result = {
    completed: true,
    dispatched: true,
    dispatchStatus: "sent" as const,
    ...(receipt && receipt.effectVerified !== undefined && { effectVerified: receipt.effectVerified })
  };
  if (!observeAfter) return { ...result, requiresObservation: true };
  const remaining = () =>
    Math.max(
      1,
      Math.floor(Math.min(operationDeadline - 500, (deadline ?? Infinity) - 250) - performance.now())
    );
  const sameWindow = async (signal: AbortSignal) => {
    if (!watchWindows) return;
    const opened = before && (await openedWindows(driver, session, before, signal));
    if (!opened || opened.length) throw new WindowChange(opened);
  };
  const started = performance.now();
  // Exact value checks use the driver receipt; the public AX value may be a prefix.
  const match = receipt ? receipt.fieldMatches : undefined;
  const field = after?.kind === "field";
  const checked = field && typeof match === "boolean";
  const fieldCheck = field
    ? {
        check: {
          kind: "field",
          status: checked ? (match ? "condition_met" : "mismatch") : "unavailable",
          ...(!checked && { reason: match === null ? "field_identity_unavailable" : "driver_unsupported" })
        }
      }
    : {};
  try {
    if (after?.kind === "condition") {
      const waited = await waitForCondition(
        session,
        combined,
        after,
        Math.min(remaining(), after.timeoutMs),
        { observed, dispatchFrame, sameWindow },
        dispatch
      );
      return { ...result, ...waited };
    }
    if (!dispatchFrame.pixelDigest && !checked) await delay(100, undefined, { signal: combined });
    const observation = await observations.capture(
      session,
      combined,
      DEFAULT_AX_ELEMENTS,
      undefined,
      checked
        ? undefined
        : {
            beforeAction: dispatchFrame.pixelDigest,
            ...(deadline !== undefined && { timeoutMs: remaining() })
          }
    );
    record("observe", "completed");
    await sameWindow(combined);
    // An unsupported driver still produced the usual settled observation.
    // An attempted comparison that lost identity cannot be used for the next action.
    const requiresObservation = field && (match === null || match === false);
    if (requiresObservation) session.observation = undefined;
    return { ...result, ...fieldCheck, requiresObservation, observation };
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 上面的 throw 分支让 TS 把 combined.aborted 收窄为 false，但 delay 等待期间中止时 catch 仍会带着已中止的 signal 到达这里
    if (combined.aborted) abortAfterDispatch(combined);
    session.observation = undefined;
    const condition = after?.kind === "condition";
    const timeout = error instanceof ComputerUseError && error.errorCode === "wait_capture_timeout";
    const check = condition
      ? {
          check: {
            kind: after.kind,
            status: timeout ? "timeout" : "unavailable",
            waitedMs: Math.round(performance.now() - started),
            reason:
              error instanceof WindowChange
                ? error.message
                : timeout
                  ? "wait_capture_timeout"
                  : "observation_failed"
          }
        }
      : fieldCheck;
    if (error instanceof WindowChange) {
      record("observe", error.message);
      return {
        ...result,
        ...check,
        requiresObservation: true,
        ...(error.opened
          ? { openedWindows: error.opened, canFollowWindow: true }
          : { windowDiscoveryFailed: true })
      };
    }
    record("observe", "failed");
    // The action was already sent. A capture failure must not invite a retry of it.
    return {
      ...result,
      ...check,
      requiresObservation: true,
      observationErrorCode: error instanceof ComputerUseError ? error.errorCode : "observation_failed",
      observationError: error instanceof Error ? error.message : "操作后观察失败"
    };
  }
}
