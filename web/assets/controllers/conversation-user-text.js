import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { atConversationEnd } from "./conversation-layout.js";

// Keep the original text (including reference chips) separate from the control.
// The button keeps its state while a streaming reply reconciles the text.
export function userText(html) {
  return `<formicand-user-text><div class="user-text">${html}</div><button type="button" class="user-text-toggle" data-ui-owned="user-text-toggle" aria-expanded="false" hidden></button></formicand-user-text>`;
}

function setExpanded(button, expanded) {
  button.setAttribute("aria-expanded", String(expanded));
  button.innerHTML = expanded ? ui`收起${icon("chevron-up")}` : ui`展开全文${icon("chevron-down")}`;
}

export function installUserText() {
  // The collapsed box still lays out a sixth line. Measure it after wrapping,
  // including font and pane size changes, without scanning the conversation.
  const observer = new ResizeObserver((entries) => {
    const changes = [];
    const panes = new Set();
    for (const { target, contentRect } of entries) {
      if (!target.isConnected || !contentRect.height) continue;
      const button = target.nextElementSibling;
      const lineHeight = Number.parseFloat(getComputedStyle(target).lineHeight);
      const fits = Math.round(contentRect.height / lineHeight) <= 5;
      if (button.hidden === fits) continue;
      changes.push({ button, fits });
      panes.add(target.closest(".chat-scroll"));
    }
    // History is positioned before the first resize notification. Account for
    // new controls only in panes already following the newest reply.
    if (!changes.length) return;
    const following = [...panes].filter((pane) => pane && atConversationEnd(pane));
    for (const { button, fits } of changes) {
      if (!button.firstChild) setExpanded(button, false);
      button.hidden = fits;
    }
    for (const pane of following) pane.scrollTop = pane.scrollHeight;
  });
  customElements.define(
    "formicand-user-text",
    class extends HTMLElement {
      connectedCallback() {
        observer.observe(this.firstElementChild);
        const button = this.lastElementChild;
        button.onclick = () => {
          const expanded = button.getAttribute("aria-expanded") !== "true";
          setExpanded(button, expanded);
          if (!expanded) this.scrollIntoView({ block: "nearest", behavior: "instant" });
        };
      }

      disconnectedCallback() {
        observer.unobserve(this.firstElementChild);
      }
    }
  );
}
