/**
 * Main's runtime adds the current Task state to the newest message of each
 * model request. A fake provider that reads the latest tool result or user
 * text takes it off first.
 */
export const withoutMainState = (text) =>
  text.replace(/\n?<formicand_main_context>\n[\s\S]*\n<\/formicand_main_context>$/, "");

/** Completions sends user content as blocks and tool output as a string. */
export function mainWorkingDirectory(request) {
  const { content } = request.messages.at(-1);
  const text = typeof content === "string" ? content : content.at(-1).text;
  const tail = text.match(/<formicand_main_context>\n([\s\S]*)\n<\/formicand_main_context>$/);
  return tail?.[1].match(/^Current working directory: (.+)$/m)?.[1];
}

/** Read a real Inbox decision from the model context, after the tool's pending receipt. */
export function humanDecision(requests, requestId) {
  for (const request of requests) {
    for (const message of request.messages) {
      const text =
        typeof message.content === "string"
          ? message.content
          : (message.content ?? []).map((part) => part.text ?? "").join("");
      const packet = text.match(/Formicand human answer received from Inbox:\n([^\n]+)/);
      if (!packet) continue;
      const payload = JSON.parse(packet[1]);
      if (payload.requestId === requestId) return payload;
    }
  }
  throw new Error("No Inbox decision for " + requestId);
}
