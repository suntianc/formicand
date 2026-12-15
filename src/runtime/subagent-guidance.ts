/**
 * Prompt text for a role a delegated process runs.
 *
 * One copy serves the wording Main writes and the tool names the model sees, so
 * the prompt and the tool table cannot drift apart.
 */

/** The upward question channel, when the Subagent may reach Main. */
export const ASK_MAIN_GUIDANCE =
  "Investigate first. Use ask_main only if a missing decision changes your approach and you cannot resolve it locally. Ask Maestro one question in a separate turn. Give a safe fallback for a timeout and disclose any assumption you use. Silence never grants permission.";

/** The Subagent -> Subagent channel. */
export const SEND_PEER_MESSAGE_GUIDANCE =
  "For a peer identified by Maestro, use send_peer_message with its callId to share a short question, correction or finding. Link files instead of copying long output.";

/** Model-facing description of ask_main, shared by both execution paths. */
export const ASK_MAIN_TOOL_DESCRIPTION =
  "Ask Maestro for one decision and wait for a reply. Call this tool alone. State what you can safely do without an answer if the wait expires.";

/** Model-facing description of send_peer_message, shared by both execution paths. */
export const SEND_PEER_MESSAGE_TOOL_DESCRIPTION =
  "Send a short, non-blocking message to another Subagent in this Task. The target must be a callId supplied by Maestro. The message is queued for the peer's next safe turn; this tool never waits for a reply.";
