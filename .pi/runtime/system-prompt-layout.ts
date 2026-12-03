import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

/**
 * Send the system prompt Formicand lays out, in its own section order.
 *
 * Pi keeps the prompt in the transcript as a leading system message plus later
 * messages that patch sections by name, and orders the sections its own way.
 * The request carries one prompt instead: the leading message holds exactly
 * the sections `layout` returns from the prompt the transcript describes now,
 * and later system messages keep only the tools they add or remove, so a
 * section changes only when Formicand writes it differently.
 */
export function withSystemLayout(
  messages: AgentMessage[],
  layout: (current: Readonly<Partial<Record<string, string>>>) => Record<string, string>
): AgentMessage[] {
  const current: Partial<Record<string, string>> = {};
  for (const [name, text] of Object.entries(getCurrentSystemMessage(messages)?.sections ?? {}))
    if (text !== null) current[name] = text;
  let leading = true;
  return messages.flatMap((message): AgentMessage[] => {
    if (message.role !== "system") return [message];
    if (leading) {
      leading = false;
      return [{ ...message, sections: layout(current) }];
    }
    const { sections: _sections, ...rest } = message;
    const content = typeof rest.content === "string" ? rest.content : rest.content.length;
    return rest.toolsAdded?.length || rest.toolsRemoved?.length || content ? [rest] : [];
  });
}

/** The named sections of `current`, in `order`; any other section is left out. */
export function pickSections(
  current: Readonly<Partial<Record<string, string>>>,
  order: readonly string[]
): Record<string, string> {
  return Object.fromEntries(
    order.flatMap((name) => {
      const text = current[name];
      return text ? [[name, text]] : [];
    })
  );
}
