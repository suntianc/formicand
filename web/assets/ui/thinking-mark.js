import { escapeHtml } from "./html.js";

export function thinkingMark(key) {
  return `<formicand-thinking class="thinking-spinner" data-thinking-key="${escapeHtml(key)}" aria-hidden="true"><i class="gravity-ink"></i><i class="gravity-pearl"></i><i class="gravity-orange"></i></formicand-thinking>`;
}
