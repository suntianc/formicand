import { setTimeout as delay } from "node:timers/promises";
import { computerAction, ComputerUseError } from "./computer-action.js";
import { DEFAULT_AX_ELEMENTS } from "./accessibility.js";
import type { ComputerDriver, ComputerFrame, ComputerWindow } from "./computer-driver.js";
import type { ComputerObservations, ComputerSession } from "./computer-observation.js";
import { blockedWindowReason } from "../security/window-blocklist.js";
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
    return [];
  }
}

export async function dispatchComputerAction(
  session: ComputerSession,
  combined: AbortSignal,
  {
    action,
    observationId,
    observeAfter,
    driver,
    observations,
    clock,
    record
  }: {
    action: ReturnType<typeof computerAction>;
    observationId: string | undefined;
    observeAfter: boolean;
    driver: ComputerDriver;
    observations: ComputerObservations;
    clock: () => number;
    record: (operation: string, outcome: string) => void;
  }
) {
  if (session.mode !== "control") throw new ComputerUseError(403, "当前会话只允许观察");
  if (driver.actionTypes && !driver.actionTypes.includes(action.type))
    throw new ComputerUseError(409, "此驱动不支持该动作，请选择可用动作或交给用户", "unsupported_action");
  if (action.type === "restore") {
    if (!driver.restore) throw new ComputerUseError(409, "此驱动不支持显式还原", "unsupported_action");
    if (observationId !== undefined || !session.restoreId || action.restoreId !== session.restoreId)
      throw new ComputerUseError(
        409,
        "还原凭据已过期，请重新检查窗口状态",
        "stale_restore",
        "not_sent",
        true
      );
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
  let nativeAction = action;
  let dispatchFrame: ComputerFrame = observed;
  if ("elementId" in action) {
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
    nativeAction = { ...action, elementId: element.elementId };
    if (expired) {
      session.observation = undefined;
      const fresh = await observations.captureFrame(session, combined, observed.limit, observed.start);
      const match = fresh.accessibility?.elements.find(
        (candidate) => candidate.elementId === element.elementId
      );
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
      dispatchFrame = fresh;
    }
  }
  // Every input consumes its observation, even when delivery fails: retrying
  // an uncertain click or keystroke must never duplicate a physical effect.
  session.observation = undefined;
  let receipt;
  // Windows the click or key may open in the same application, to follow without a discover.
  const before =
    observeAfter && action.type !== "type" ? await windowIds(driver, session, combined) : undefined;
  try {
    if (nativeAction.type === "type" && nativeAction.keys) {
      const { keys, ...typed } = nativeAction;
      await driver.act(session.target, typed, dispatchFrame, combined);
      receipt = await driver
        .act(session.target, { type: "key", keys }, dispatchFrame, combined)
        .catch((error: unknown) => {
          // The text is already in the target; only the trailing key is uncertain.
          throw new ComputerUseError(
            error instanceof ComputerUseError ? error.status : 502,
            (error instanceof Error ? error.message : "按键投递状态未知") + "（文字已输入，按键未确认）",
            error instanceof ComputerUseError ? error.errorCode : "driver_failed",
            "sent",
            true
          );
        });
    } else receipt = await driver.act(session.target, nativeAction, dispatchFrame, combined);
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
  record(action.type, "dispatched");
  if (combined.aborted) abortAfterDispatch(combined);
  // completed is retained for existing HTTP consumers; it only acknowledges dispatch.
  const result = {
    completed: true,
    dispatched: true,
    dispatchStatus: "sent" as const,
    ...(receipt && { effectVerified: receipt.effectVerified })
  };
  if (!observeAfter) return { ...result, requiresObservation: true };
  try {
    // Older drivers can take a follow-up snapshot without comparing pixels.
    if (!dispatchFrame.pixelDigest) await delay(100, undefined, { signal: combined });
    const observation = await observations.capture(session, combined, DEFAULT_AX_ELEMENTS, undefined, {
      beforeAction: dispatchFrame.pixelDigest
    });
    record("observe", "completed");
    const opened = before && (await openedWindows(driver, session, before, combined));
    return {
      ...result,
      ...(opened?.length && { openedWindows: opened }),
      requiresObservation: false,
      observation
    };
  } catch (error) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 上面的 throw 分支让 TS 把 combined.aborted 收窄为 false，但 delay 等待期间中止时 catch 仍会带着已中止的 signal 到达这里
    if (combined.aborted) abortAfterDispatch(combined);
    record("observe", "failed");
    // The action was already sent. A capture failure must not invite a retry of it.
    return {
      ...result,
      requiresObservation: true,
      observationErrorCode: error instanceof ComputerUseError ? error.errorCode : "observation_failed",
      observationError: error instanceof Error ? error.message : "操作后观察失败"
    };
  }
}
