import { findReferenceSpans } from "../references.js";
import { ui } from "../ui/language.js";
import { collapsedUserText } from "./conversation-user-text.js";

// Read only the default message bodies. Activity disclosures, including ones
// opened manually, and previous file cards live outside these elements.
function previousTurn(messages) {
  const prompts = [];
  let assistant = "";
  function readReply(node) {
    if (assistant.length >= 4096) return;
    if (node.nodeType === Node.TEXT_NODE) {
      assistant += node.data.slice(0, 4096 - assistant.length);
      return;
    }
    if (
      node.nodeType !== Node.ELEMENT_NODE ||
      // These stay outside the default text even after the user reveals them.
      node.matches(
        "details, button, figcaption, svg, .sr-only, .katex-mathml, .diff-split, [data-terminal-rest], .diagram-block, [data-genui], [hidden]:not(.diff-inline)"
      )
    )
      return;
    if (node.hasAttribute("data-code-preview-length")) {
      assistant +=
        node.textContent.slice(0, Math.min(Number(node.dataset.codePreviewLength), 4096 - assistant.length)) +
        "\n";
      return;
    }
    for (const child of node.childNodes) {
      readReply(child);
      if (assistant.length >= 4096) return;
    }
    if (node.matches("p, br, li, tr, pre, h1, h2, h3, h4, h5, h6, .terminal-line")) assistant += "\n";
    else if (node.matches("td, th")) assistant += " ";
  }
  for (const message of messages) {
    if (message.classList.contains("user")) {
      const words = message.querySelector("formicand-user-text > .user-text");
      if (words) prompts.push(collapsedUserText(words));
    } else {
      const body = message.querySelector(":scope > .message-copy > .markdown-body");
      if (body) readReply(body);
    }
  }
  const user = prompts.join("\n").trim().slice(-2048);
  return user || assistant.trim() ? { user, assistant: assistant.trim() } : undefined;
}

export function createComposerPolish({
  $,
  state,
  api,
  composerSession,
  composerMenu,
  composerModel,
  getProjectId,
  lastRoundMessages
}) {
  const input = $("#composer-input");
  const button = $("#composer-polish");
  const label = button.querySelector(".polish-label");
  const status = $("#polish-status");
  const field = input.closest(".composer-field");
  let current;
  let composing = false;
  let blocked = true;

  function snapshot() {
    return {
      draft: input.value,
      task: state.selected,
      token: composerSession.currentToken,
      identity: composerSession.shownDraftIdentity,
      projectId: getProjectId(),
      attachments: state.attachments.map((file) => file.uploadId || file.name)
    };
  }

  function matches(entry) {
    return (
      entry &&
      entry.task === state.selected &&
      entry.token === composerSession.currentToken &&
      entry.identity === composerSession.shownDraftIdentity &&
      entry.draft === input.value &&
      entry.projectId === getProjectId() &&
      entry.attachments.length === state.attachments.length &&
      entry.attachments.every((id, i) => id === (state.attachments[i].uploadId || state.attachments[i].name))
    );
  }

  function reset() {
    current?.controller?.abort();
    current = undefined;
  }

  function sync(disabled = blocked) {
    blocked = disabled;
    // During submission the sent value is retained only for failure recovery.
    const sent = input.classList.contains("is-sent");
    if (current && (sent || !matches(current) || (current.controller && blocked) || composerSession.editing))
      reset();
    const mode = current?.mode || (!sent && input.value.trim() ? "ready" : "rest");
    const busy = mode === "busy";
    button.disabled = busy || mode === "rest" || composing || (blocked && mode !== "undo");
    if (button.dataset.mode === mode) return;
    button.dataset.mode = mode;
    const text =
      mode === "undo"
        ? ui("撤销润色")
        : busy
          ? ui("润色中")
          : mode === "error"
            ? ui("润色失败，重试")
            : mode === "same"
              ? ui("无需修改")
              : ui("润色提示词");
    label.textContent = text;
    button.setAttribute("aria-busy", String(busy));
    button.setAttribute("aria-label", mode === "same" ? ui("润色提示词") : text);
    status.textContent = mode === "undo" ? ui("已润色，可撤销") : current ? text : "";
  }

  function tokens(text) {
    return findReferenceSpans(text, composerMenu.references(text))
      .map((span) => span.token)
      .sort();
  }

  function undo() {
    if (current?.mode !== "undo" || !matches(current)) return;
    const original = current.original;
    reset();
    composerMenu.replaceDraft(original);
    sync();
  }

  async function polish() {
    if (button.disabled) return;
    if (current?.mode === "undo") return undo();
    composerMenu.close();
    const controller = new AbortController();
    const request = { ...snapshot(), mode: "busy", controller };
    current = request;
    sync();
    const { draft, projectId } = request;
    try {
      const files = composerMenu
        .references(draft)
        .filter((ref) => ref.kind === "file")
        .map((ref) => ref.path);
      const { text } = await api("/api/composer/polish", {
        method: "POST",
        signal: controller.signal,
        json: {
          draft,
          projectId,
          model: composerModel.model || composerModel.defaultModel || undefined,
          profileId: composerModel.profileId || undefined,
          previousTurn: previousTurn(lastRoundMessages()),
          attachments: state.attachments.map((file) => file.name.split(/[\\/]/).at(-1)).slice(0, 32),
          files: files.filter((path) => path.length <= 1024).slice(0, 32)
        }
      });
      if (current !== request || !matches(request)) return;
      if (
        typeof text !== "string" ||
        !text.trim() ||
        JSON.stringify(tokens(draft)) !== JSON.stringify(tokens(text))
      )
        throw new Error("Invalid polished draft");
      if (text === draft) {
        current = { ...snapshot(), mode: "same" };
      } else {
        const active = document.activeElement;
        const focus = active === button || active === document.body || field.contains(active);
        composerMenu.replaceDraft(text, { focus });
        current = { ...snapshot(), mode: "undo", original: draft };
      }
    } catch (error) {
      if (current === request)
        current =
          error?.name === "AbortError" || !matches(request) ? undefined : { ...snapshot(), mode: "error" };
    } finally {
      sync();
    }
  }

  button.addEventListener("click", polish);
  field.addEventListener("compositionstart", () => {
    composing = true;
    reset();
    sync();
  });
  field.addEventListener("compositionend", () => {
    composing = false;
    sync();
  });
  field.addEventListener(
    "keydown",
    (event) => {
      if (
        current?.mode !== "undo" ||
        !matches(current) ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "z"
      )
        return;
      event.preventDefault();
      undo();
    },
    true
  );
  return { sync };
}
