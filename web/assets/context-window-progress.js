const STEP = /^main\.window_(requested|started|finished|failed)$/;
/** A finished handoff is in the session a moment later; past this the next read is trusted as it is. */
const SETTLE_MS = 20_000;
/** A request this page sent shows until Main reports on it, at most this long. */
const REQUEST_MS = 60_000;
/** The summary request gives up after three minutes; a change with no end past this was cut off. */
const STALE_MS = 300_000;

/**
 * Where a window change of the open conversation stands.
 *
 * Main records each step in its Run's ledger (main.window_*): `requested`
 * while the step in flight ends, `started` when the handoff is being written,
 * `finished` or `failed`. The change is over once the session holds a window
 * that began after it started. `request` is the page's own /compact before
 * Main has reported, so the conversation answers at once.
 *
 * Returns `{ kind: "queued" }`, `{ kind: "compacting", startedAt }`,
 * `{ kind: "failed", error, at }`, or undefined when nothing is under way.
 */
export function contextWindowProgress({ detail, request, now = Date.now() }) {
  if (!detail?.task) return undefined;
  let newestWindow = -Infinity;
  for (const window of detail.contextWindows ?? [])
    if (window.timestamp > newestWindow) newestWindow = window.timestamp;
  const steps = [];
  for (const record of detail.runtimeEvents ?? []) {
    const phase = STEP.exec(record?.type ?? "")?.[1];
    const at = Date.parse(record?.occurredAt ?? "");
    if (phase && Number.isFinite(at)) steps.push({ phase, at, error: record.payload?.error });
  }
  steps.sort((a, b) => a.at - b.at);
  const last = steps.at(-1);
  if (
    request?.taskId === detail.task.taskId &&
    (!last || request.at > last.at) &&
    newestWindow < request.at &&
    now - request.at < REQUEST_MS
  )
    return request.queued ? { kind: "queued" } : { kind: "compacting", startedAt: request.at };
  if (!last || newestWindow >= last.at) return undefined;
  if (last.phase === "failed") {
    // A message sent since moves the conversation on; the failure was its answer.
    const answered = (detail.messages ?? []).some(
      (message) => message.role === "user" && Number(message.timestamp) > last.at
    );
    return answered ? undefined : { kind: "failed", error: String(last.error ?? ""), at: last.at };
  }
  if (last.phase === "requested") return now - last.at < STALE_MS * 6 ? { kind: "queued" } : undefined;
  const startedAt = steps.findLast((step) => step.phase === "started")?.at ?? last.at;
  if (newestWindow >= startedAt || now - startedAt > STALE_MS) return undefined;
  if (last.phase === "finished" && now - last.at > SETTLE_MS) return undefined;
  return { kind: "compacting", startedAt };
}

/** The open conversation's window change, with the page's own pending /compact. */
export function selectedWindowProgress(state) {
  if (!state.selected || state.detail?.task?.taskId !== state.selected) return undefined;
  return contextWindowProgress({ detail: state.detail, request: state.windowRequest });
}

/**
 * Keeps the open conversation's window change current. A conversation
 * between turns has no event stream, so while a change is under way the Task
 * is read again every 1.5s; the sidebar row is redrawn when one starts or ends.
 */
export function createWindowWatch({ state, loadDetail, renderList }) {
  let timer;
  let shown;
  return {
    sync() {
      const kind = selectedWindowProgress(state)?.kind;
      const key = `${state.selected}:${kind === "compacting"}`;
      if (key !== shown) {
        shown = key;
        renderList();
      }
      if (kind !== "compacting" && kind !== "queued") {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (timer !== undefined) return;
      const taskId = state.selected;
      timer = setTimeout(() => {
        timer = undefined;
        if (state.selected === taskId) void loadDetail(taskId, { poll: true });
      }, 1500);
    }
  };
}
