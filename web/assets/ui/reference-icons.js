import { fileIcon } from "./file-icons.js";

function wrapSvg(body, kind) {
  return `<svg class="ref-icon ref-icon-${kind}" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** Isometric layered skill cube (Codex-style hexagonal cube with diagonal seam). */
export function skillIcon() {
  return wrapSvg(
    '<path d="M8 1.6 13.6 4.75v6.5L8 14.4 2.4 11.25v-6.5L8 1.6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
      '<path d="M2.6 4.9 8 8l5.4-3.1" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>' +
      '<path d="M8 8v6.25" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
      '<path d="M2.6 8.15 8 11.25l5.4-3.1" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" opacity="0.72"/>',
    "skill"
  );
}

/** Sleek geometric agent emblem (faceted core diamond with subtle orbit frame). */
export function agentIcon() {
  return wrapSvg(
    '<rect x="2.1" y="3.1" width="11.8" height="9.8" rx="3.1" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M8 1.4v1.7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' +
      '<circle cx="5.9" cy="8" r="1.05" fill="currentColor"/>' +
      '<circle cx="10.1" cy="8" r="1.05" fill="currentColor"/>' +
      '<path d="M6.4 10.6c.45.35 1 .52 1.6.52s1.15-.17 1.6-.52" stroke="currentColor" stroke-width="1.15" stroke-linecap="round"/>',
    "agent"
  );
}

/** Layered data-prism glyph for MCP resources. */
export function resourceIcon() {
  return wrapSvg(
    '<ellipse cx="8" cy="4.2" rx="5.2" ry="2.1" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M2.8 4.2v3.8c0 1.16 2.33 2.1 5.2 2.1s5.2-.94 5.2-2.1V4.2" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M2.8 8v3.8c0 1.16 2.33 2.1 5.2 2.1s5.2-.94 5.2-2.1V8" stroke="currentColor" stroke-width="1.3"/>',
    "resource"
  );
}

/** Editorial prompt-template card glyph for `/` prompt snippets. */
export function promptIcon() {
  return wrapSvg(
    '<rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.6" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M5.1 5.8h5.8M5.1 8.3h4.2M5.1 10.8h2.6" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
      '<path d="M11 9.1l.45 1.05 1.05.45-1.05.45-.45 1.05-.45-1.05-1.05-.45 1.05-.45.45-1.05Z" fill="currentColor"/>',
    "prompt"
  );
}

/** Crisp slash-command keycap glyph for `/` actions. */
export function commandIcon() {
  return wrapSvg(
    '<rect x="2" y="2" width="12" height="12" rx="3" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M9.6 4.8 6.4 11.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
    "command"
  );
}

export function fileTypeIcon(path) {
  return fileIcon(path, { className: "ref-icon" });
}

/** Handcrafted icon for any `/` or `@` reference object. */
export function referenceIcon(reference) {
  if (!reference) return fileTypeIcon("");
  if (reference.kind === "skill") return skillIcon();
  if (reference.kind === "agent") return agentIcon();
  if (reference.kind === "mcp_resource") return resourceIcon();
  return fileTypeIcon(reference.path);
}
