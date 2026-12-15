import { agentAvatar, ROLE_NAMES } from "../agent-names.js";
import { escapeHtml as esc } from "./html.js";
import { replyTime } from "./time-format.js";

export function mainAuthor(timestamp) {
  const time = Number.isFinite(timestamp) ? replyTime(timestamp) : null;
  return `<header class="reply-author">${agentAvatar("main")}${ROLE_NAMES.main}${time ? `<span class="reply-time" tabindex="0"><time datetime="${esc(time.iso)}">${esc(time.short)}</time><span class="reply-time-full" role="tooltip">${esc(time.full)}</span></span>` : ""}</header>`;
}

// A custom portrait is shared by every Queen turn through the conversation's CSS variables.
export const queenAuthor =
  '<header class="reply-author"><span class="agent-avatar" aria-hidden="true"></span>Queen</header>';
