import { escapeHtml } from "../ui/html.js";

/** Icons share the shell's SVG sprite; decorative marks never change accessible names. */
export function icon(name, className = "") {
  return `<svg class="ui-icon ${escapeHtml(className)}" aria-hidden="true" focusable="false"><use href="#i-${escapeHtml(name)}"/></svg>`;
}
