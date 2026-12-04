import { applyMainParkEvent, runtimeLogMarks, streamRecordKey } from "../conversation.js";

/** Owns the selected conversation's SSE. */
export function createConnectionController({
  state,
  renderConversation,
  renderRunState,
  loadDetail,
  openStream
}) {
  let streamOpened = false;
  let eventStream, eventStreamTaskId, eventStreamRunId, detailRefreshTimer;
  let streamAbort, streamTaskId, streamRunId;
  let eventStreamKeys = new Set();
  let renderFrame;
  let pendingStreamRecords = [];
  let pendingStreamTaskId;
  let disposed = false;
  const resume = () => {
    if (state.selected) connectEventStream(state.selected);
  };
  const dispose = () => {
    disposed = true;
    close();
    window.removeEventListener("pagehide", close);
    window.removeEventListener("pageshow", resume);
  };
  window.addEventListener("pagehide", close);
  window.addEventListener("pageshow", resume);
  function resetPendingStream() {
    pendingStreamRecords = [];
    pendingStreamTaskId = undefined;
  }
  function scheduleStreamRender(taskId, record = null) {
    if (pendingStreamTaskId !== undefined && pendingStreamTaskId !== taskId) {
      pendingStreamRecords = null;
    }
    pendingStreamTaskId = taskId;
    if (record === null) {
      pendingStreamRecords = null;
    } else if (Array.isArray(pendingStreamRecords)) {
      pendingStreamRecords.push(record);
    }
    if (renderFrame !== undefined) return;
    renderFrame = requestAnimationFrame(() => {
      renderFrame = undefined;
      const streamRecords = pendingStreamTaskId === taskId ? pendingStreamRecords : null;
      resetPendingStream();
      if (state.selected !== taskId || state.detail?.task?.taskId !== taskId) return;
      renderConversation(
        state.detail.messages || [],
        state.detail.task || {},
        streamRecords?.length ? { streamRecords } : undefined
      );
    });
  }

  /**
   * Follow the selected conversation's run stream.
   *
   * The transport is injected: the shared management client reads SSE through
   * `fetch` so the session credential travels in a header and the bound backend
   * may be another local origin. `EventSource` stays as the fallback for hosts
   * that only render the page's own backend.
   */
  function connectEventStream(taskId) {
    if (disposed) return;
    const task =
      state.detail?.task?.taskId === taskId
        ? state.detail.task
        : state.tasks.find((entry) => entry.taskId === taskId);
    const runId = task?.activeRunId;
    if (eventStream && eventStreamTaskId === taskId && eventStreamRunId === runId) return;
    if (streamTaskId === taskId && streamRunId === runId) return;
    clearTimeout(detailRefreshTimer);
    detailRefreshTimer = undefined;
    if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
    renderFrame = undefined;
    resetPendingStream();
    eventStream?.close();
    streamAbort?.abort();
    streamAbort = undefined;
    streamOpened = false;
    eventStream = undefined;
    streamTaskId = undefined;
    streamRunId = undefined;
    eventStreamTaskId = undefined;
    eventStreamRunId = undefined;
    eventStreamKeys = new Set();
    if (!taskId) return;
    // Inactive tasks are reconstructed from their persisted runtime log. A
    // replay here races the detail request and can append the same history
    // twice while returning to a task.
    if (task && !["running", "waiting"].includes(task.status)) return;
    // The stream replays the current run history on connect. Keep O(1) keys so
    // that replaying a long transcript does not scan thousands of DOM records
    // for every token-sized event.
    const saved = state.detail?.task?.taskId === taskId ? state.detail.runtimeEvents || [] : [];
    const seenKeys = (eventStreamKeys = new Set(saved.map(streamRecordKey)));
    // The saved history already covers this run's log up to its last event;
    // the stream continues from there instead of replaying every delta.
    const after = (runtimeLogMarks(saved).get(runId) ?? -1) + 1;
    const streamPath = `/api/tasks/${encodeURIComponent(taskId)}/stream${after ? `?after=${after}` : ""}`;
    const applyRecord = (record, isCurrent) => {
      if (
        !isCurrent() ||
        state.selected !== taskId ||
        state.detail?.task?.taskId !== taskId ||
        state.detail.task.activeRunId !== runId
      )
        return;
      const refreshDetail = () => {
        if (detailRefreshTimer) return;
        detailRefreshTimer = setTimeout(() => {
          detailRefreshTimer = undefined;
          if (state.selected === taskId) void loadDetail(taskId);
        }, 120);
      };
      // The end of a turn is written after the events that announce it, so
      // the read those events start can still see the turn running.
      if (record.type === "main.turn_state") {
        if (record.runId === runId && record.active !== !!state.detail.runtime?.active) refreshDetail();
        return;
      }
      let parkChanged = false;
      const key = streamRecordKey(record);
      // Only durable event IDs can identify a replay across distinct tool turns.
      if (record.eventId && seenKeys.has(key)) return;
      if (state.detail && key && !seenKeys.has(key)) {
        seenKeys.add(key);
        // Appended in place. Copying the whole array per event made this
        // quadratic over a run — by ten thousand events one token cost ~33ms of
        // copying plus the garbage it left for the collector, which is the
        // stutter that showed up as the reply streamed. Nothing holds a reference
        // to the old array: the render reads `state.detail.runtimeEvents` fresh.
        if (!Array.isArray(state.detail.runtimeEvents)) state.detail.runtimeEvents = [];
        state.detail.runtimeEvents.push(record);
        if (record.type === "runtime_event") {
          parkChanged = applyMainParkEvent(state.detail, record);
          if (parkChanged) renderRunState();
          scheduleStreamRender(taskId, parkChanged ? null : record);
        } else {
          pendingStreamRecords = null;
        }
      }
      if (
        parkChanged ||
        record.type !== "runtime_event" ||
        (record.payload?.type === "tool_execution_end" && record.payload?.toolName === "askhuman")
      )
        refreshDetail();
    };
    if (openStream) {
      const controller = (streamAbort = new AbortController());
      streamTaskId = taskId;
      streamRunId = runId;
      const isCurrent = () => streamAbort === controller;
      void openStream(streamPath, {
        signal: controller.signal,
        onOpen: () => {
          if (isCurrent()) streamOpened = true;
        },
        onRecord: (record) => applyRecord(record, isCurrent)
      })
        // eslint-disable-next-line no-restricted-syntax -- a failed stream is not reported here: the finally block re-reads the detail, which reconnects or marks the backend offline
        .catch(() => undefined)
        .finally(() => {
          if (!isCurrent()) return;
          streamAbort = undefined;
          streamTaskId = undefined;
          streamRunId = undefined;
          streamOpened = false;
          // The detail read reconnects once the Task reports an active run;
          // reconnecting here would 409-loop while the list is still loading.
          if (state.selected === taskId) void loadDetail(taskId, { poll: true });
        });
      return;
    }
    if (!window.EventSource) return;
    eventStreamTaskId = taskId;
    eventStreamRunId = runId;
    const stream = (eventStream = new EventSource(streamPath));
    stream.onopen = () => {
      if (eventStream === stream) streamOpened = true;
    };
    stream.onmessage = (message) => {
      if (eventStream !== stream) return;
      let record;
      try {
        record = JSON.parse(message.data);
        // eslint-disable-next-line no-restricted-syntax -- a single malformed SSE frame from the backend is skipped; the stream keeps delivering later records
      } catch {
        return;
      }
      applyRecord(record, () => eventStream === stream);
    };
    stream.onerror = () => {
      stream.close();
      if (eventStream === stream) {
        streamOpened = false;
        if (state.selected === taskId) void loadDetail(taskId, { poll: true });
        eventStream = undefined;
        eventStreamTaskId = undefined;
        eventStreamRunId = undefined;
      }
    };
  }

  function close() {
    eventStream?.close();
    streamAbort?.abort();
    streamAbort = undefined;
    streamTaskId = undefined;
    streamRunId = undefined;
    streamOpened = false;
    eventStream = undefined;
    eventStreamTaskId = undefined;
    eventStreamRunId = undefined;
    eventStreamKeys = new Set();
    clearTimeout(detailRefreshTimer);
    detailRefreshTimer = undefined;
    if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
    renderFrame = undefined;
    resetPendingStream();
  }
  return {
    isStreaming(taskId) {
      return streamOpened && (eventStreamTaskId === taskId || streamTaskId === taskId);
    },
    dispose,
    connect: connectEventStream,
    remember(taskId, records) {
      if (eventStreamTaskId === taskId || streamTaskId === taskId)
        for (const record of records || []) eventStreamKeys.add(streamRecordKey(record));
    },
    close
  };
}
