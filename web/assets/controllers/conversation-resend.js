/**
 * An edit being sent replaces its message and what followed it in place.
 * Keeping the same round structure and cutting the replaced runtime events
 * avoids shifting earlier rounds or flashing an empty pane before the backend's
 * new version arrives.
 * @returns the messages and events to draw, and whether an edit is on its way.
 */
export function withResentEdit(messages, runtimeEvents, task, resend) {
  const from = resend ? (messages || []).findIndex((message) => message.id === resend.messageId) : -1;
  if (from < 0) return { messages, runtimeEvents, resendActive: false };
  return {
    messages: [
      ...messages.slice(0, from),
      { id: `${task.taskId}:resend`, role: "user", content: resend.text }
    ],
    runtimeEvents: from === 0 ? [] : beforeMessage(runtimeEvents, resend),
    resendActive: true
  };
}

/** The events up to the message being replaced, or up to the run that is already replacing it. */
function beforeMessage(runtimeEvents, resend) {
  let cutAt = runtimeEvents.findIndex((record) => {
    const event = record?.type === "runtime_event" ? record.payload : record;
    const incoming = event?.message;
    const identity = incoming?.id ?? incoming?.details?._formicandInbox?.messageId;
    return event?.type === "message_start" && identity === resend.messageId;
  });
  if (cutAt < 0 && resend.runId) {
    const hasEditContinuation = runtimeEvents.some((record) => {
      const event = record?.type === "runtime_event" ? record.payload : record;
      return (
        record?.runId === resend.runId &&
        event?.type === "message_start" &&
        event?.message?.customType === "formicand-main-continuation"
      );
    });
    if (hasEditContinuation) cutAt = runtimeEvents.findIndex((record) => record?.runId === resend.runId);
  }
  return cutAt >= 0 ? runtimeEvents.slice(0, cutAt) : runtimeEvents;
}
