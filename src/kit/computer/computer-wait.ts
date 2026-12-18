import { setTimeout as delay } from "node:timers/promises";
import { ComputerUseError } from "./computer-action.js";
import {
  computerWaitCondition,
  DEFAULT_AX_ELEMENTS,
  MAX_AX_ELEMENTS,
  waitFeedback,
  elementText,
  type AXPageAnchor,
  waitConditionMet
} from "./accessibility.js";
import type { ComputerObservations, ComputerSession } from "./computer-observation.js";
export async function waitForObservation(
  session: ComputerSession,
  combined: AbortSignal,
  condition: ReturnType<typeof computerWaitCondition>,
  timeoutMs: number,
  observations: ComputerObservations,
  record: (outcome: string) => void,
  beforePoll?: (signal: AbortSignal) => Promise<void>
) {
  const started = performance.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const polling = AbortSignal.any([combined, deadline]);
  // Replace old credentials before waiting, including on cancellation or capture failure.
  session.observation = undefined;
  let observation: Awaited<ReturnType<ComputerObservations["capture"]>> | undefined;
  let maxElements = DEFAULT_AX_ELEMENTS;
  let start: AXPageAnchor | undefined;
  let count = 0,
    incomplete = false,
    matched = false,
    tail = "",
    truncated = false;
  const present = condition.state === "absent" ? { ...condition, state: "present" as const } : condition;
  const feedback = (current: Awaited<ReturnType<ComputerObservations["capture"]>>) => ({
    scan: {
      elementCount: count,
      available: current.accessibility?.available ?? false,
      truncated
    },
    observation: waitFeedback(current, condition)
  });
  const timedOut = () => {
    if (!observation) throw new ComputerUseError(408, "等待期限内未取得窗口观察", "wait_capture_timeout");
    record("timeout");
    return {
      status: "timeout" as const,
      timeoutReason: !observation.accessibility?.available
        ? "accessibility_unavailable"
        : truncated
          ? "accessibility_truncated"
          : "condition_not_met",
      waitedMs: Math.round(performance.now() - started),
      ...feedback(observation)
    };
  };
  for (;;) {
    combined.throwIfAborted();
    const previous: ComputerSession["observation"] = session.observation;
    try {
      await beforePoll?.(polling);
      observation = await observations.capture(session, polling, maxElements, start);
    } catch (error) {
      combined.throwIfAborted();
      if (
        !deadline.aborted &&
        start &&
        error instanceof ComputerUseError &&
        error.errorCode === "scan_stalled"
      ) {
        session.observation = previous;
        const remaining = timeoutMs - (performance.now() - started);
        if (remaining > 0) await delay(Math.min(250, remaining), undefined, { signal: combined });
        if (performance.now() - started >= timeoutMs) return timedOut();
        continue;
      }
      if (
        !deadline.aborted &&
        start &&
        error instanceof ComputerUseError &&
        error.errorCode === "stale_cursor"
      ) {
        start = undefined;
        observation = undefined;
        continue;
      }
      if (!deadline.aborted) throw error;
      session.observation = previous;
      return timedOut();
    }
    const current = session.observation!;
    const tree = current.accessibility;
    if (!start) {
      count = 0;
      incomplete = false;
      matched = false;
      tail = "";
    }
    count += tree?.elements.length ?? 0;
    incomplete ||= !tree?.available || (tree.incomplete ?? (tree.truncated && !tree.next));
    truncated = Boolean(tree?.next) || (Boolean(tree?.available) && incomplete);
    matched ||= waitConditionMet(current, present);
    if (
      condition.type === "accessibility_text" &&
      condition.text.includes("\n") &&
      tree?.available &&
      tree.elements.length
    ) {
      const text = (tail ? tail + "\n" : "") + tree.elements.map(elementText).join("\n");
      if (text.includes(condition.text)) {
        matched = true;
        if (condition.state === "present" && !observation.accessibilityText?.includes(condition.text))
          observation.accessibilityText = (
            condition.text +
            "\n" +
            (observation.accessibilityText ?? "")
          ).slice(0, 16_000);
      }
      tail = text.slice(-condition.text.length);
    }
    if (condition.state === "absent" ? !matched && !incomplete && !tree?.next : matched) {
      record("condition_met");
      return {
        status: "condition_met" as const,
        waitedMs: Math.round(performance.now() - started),
        ...feedback(observation)
      };
    }
    const remaining = timeoutMs - (performance.now() - started);
    if (remaining <= 0) return timedOut();
    if (tree?.next) {
      maxElements = MAX_AX_ELEMENTS;
      start = tree.next;
      continue;
    }
    start = undefined;
    if (
      maxElements < MAX_AX_ELEMENTS &&
      observation.accessibility?.available &&
      observation.accessibility.truncated
    ) {
      maxElements = MAX_AX_ELEMENTS;
      continue;
    }
    await delay(Math.min(250, remaining), undefined, { signal: combined });
    if (deadline.aborted) return timedOut();
  }
}
