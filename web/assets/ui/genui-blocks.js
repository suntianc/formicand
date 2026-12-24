import { fallback } from "../genui/fallback.js";
import { parseUiSource, previewUiSource } from "../genui/spec.js";
import { sourceKey } from "../rich-blocks.js";

// An answer owns its shared signals. A block owns the live view, current
// draft and submitted choices. The canvas follows a block to the settled
// reply, so even its original event handlers reach the current conversation.
const replies = new WeakMap();
const blocks = new WeakMap();
const theme = () => {
  const { appearance = "system", theme: scheme = "dark" } = document.documentElement.dataset;
  return ["system", "light", "dark"].includes(appearance) ? scheme : appearance;
};
const owner = (figure) => figure.closest("[data-genui-turn]") ?? figure.closest(".markdown-body") ?? figure;

let rendererLoad;
function loadRenderer() {
  rendererLoad ??= import("../genui/render.js").catch((error) => {
    rendererLoad = undefined;
    throw error;
  });
  return rendererLoad;
}

// A tool call can split one message into sibling segments. The final reply
// joins them, so count cards and share signals across the same segments now.
function answerParts(figure) {
  const article = owner(figure);
  if (!article.classList.contains("live-answer") || !article.dataset.genuiMessage) return [article];
  const turn = CSS.escape(article.dataset.genuiTurn);
  const message = CSS.escape(article.dataset.genuiMessage);
  return article.parentElement.querySelectorAll(
    `:scope > [data-genui-turn="${turn}"][data-genui-message="${message}"]`
  );
}

// Equal examples can occur twice in a reply. Distinguish them even when an
// unrelated block is added or removed before them during streaming.
function identity(figure, parts) {
  const article = parts[0];
  const { genuiTurn: turnId, genuiMessage: message } = article.dataset;
  const hash = figure.dataset.genui;
  // The first answer keeps its original key. Later messages can contain
  // the same card, even when the earlier one isn't mounted in a closed fold.
  const key = message && message !== "0:0" ? sourceKey(message + "\n" + hash) : hash;
  let index = 0;
  let ordinal = 0;
  cards: for (const part of parts) {
    for (const sibling of part.querySelectorAll("[data-genui]")) {
      if (sibling === figure) break cards;
      ordinal++;
      if (sibling.dataset.genui === hash) index++;
    }
  }
  return { turnId, message, block: `${key}.${index}`, ordinal };
}

function restore(figure, record) {
  const raw = owner(figure).dataset.genuiChoices;
  const reply = record.reply;
  if (reply.raw !== raw) {
    const next = raw ? JSON.parse(raw) : [];
    reply.revision++;
    // Re-elect the latest shared value only if its receipt changed or
    // disappeared. Queue status alone must never undo later local edits.
    for (const [name, channel] of reply.channels) {
      if (channel.order == null) continue;
      const before = reply.choices[channel.order];
      const after = next[channel.order];
      if (
        before &&
        after?.block === before.block &&
        after.path === before.path &&
        JSON.stringify(after.values[name]) === JSON.stringify(before.values[name])
      )
        continue;
      delete channel.order;
      channel.reset = reply.revision;
    }
    reply.raw = raw;
    reply.choices = next;
  }
  if (record.revision === reply.revision) return;
  const sent = new Map();
  const latest = new Map();
  for (const [order, choice] of reply.choices.entries()) {
    if (choice.block !== record.block) continue;
    sent.set(choice.path, { caption: choice.caption, pending: Boolean(choice.pending) });
    for (const [key, value] of Object.entries(choice.values)) latest.set(key, { order, value });
  }
  // An optimistic local chip does not yet have an authoritative order.
  const saved = new Map();
  for (const [key, receipt] of latest) {
    const prior = record.latest?.get(key);
    if (
      prior?.order !== receipt.order ||
      JSON.stringify(prior.value) !== JSON.stringify(receipt.value) ||
      reply.channels.get(key)?.reset > record.revision
    )
      saved.set(key, receipt);
  }
  record.latest = latest;
  record.revision = reply.revision;
  if (!sent.size && !record.sent.size) return;
  if (
    !saved.size &&
    sent.size === record.sent.size &&
    [...sent].every(([path, receipt]) => {
      const prior = record.sent.get(path);
      return prior?.caption === receipt.caption && prior.pending === receipt.pending;
    })
  )
    return;
  record.sent = sent;
  record.saved = saved;
  record.theme = undefined;
}

function sender(canvas, record) {
  return async (text, selected) => {
    const choice = record.turnId ? { ...selected, turnId: record.turnId, block: record.block } : undefined;
    const detail = { text, choice, result: undefined };
    canvas.dispatchEvent(new CustomEvent("genui-send", { bubbles: true, detail }));
    try {
      return detail.result ? await detail.result : false;
    } finally {
      // A theme change or another client's receipt may have arrived while sending.
      requestAnimationFrame(() => {
        const current = canvas.closest("[data-genui]");
        if (current?.isConnected) void draw(current);
      });
    }
  };
}

// A receipt can replace earlier buttons with a chip. Locate the same part
// and binding, never the next input that happened to inherit its index.
function rememberFocus(canvas) {
  const active = document.activeElement;
  if (!active || !canvas.contains(active)) return;
  const part = active.closest("[data-gu-part]");
  if (!part) return;
  const controls = "input, textarea, button, select, [tabindex]";
  const at = [...part.querySelectorAll(controls)].indexOf(active);
  const key = part.dataset.guPart;
  const { selectionStart, selectionEnd } = active;
  return () => {
    if (document.activeElement !== document.body) return;
    const current = canvas.querySelector(`[data-gu-part="${CSS.escape(key)}"]`);
    const field = at < 0 ? current : current?.querySelectorAll(controls)[at];
    if (field?.tagName !== active.tagName || field.type !== active.type) return;
    field.focus({ preventScroll: true });
    if (selectionStart != null && field.selectionStart != null)
      field.setSelectionRange(selectionStart, selectionEnd);
  };
}

async function draw(figure) {
  const canvas = figure.querySelector("[data-genui-canvas]");
  if (!canvas || !figure.isConnected) return;
  const hash = figure.dataset.genui;
  const draft = figure.dataset.genuiKind === "draft";
  let record = blocks.get(figure);
  if (record?.drawing || record?.sending.size) {
    record.again = true;
    return;
  }
  const { genuiTurn, genuiMessage } = owner(figure).dataset;
  const moved = record && (record.turnId !== genuiTurn || record.message !== genuiMessage);
  if (!record || record.hash !== hash || moved) {
    const previous = record;
    const parts = answerParts(figure);
    let reply = replies.get(parts[0]);
    if (!reply || reply.genuiTurn !== genuiTurn || reply.genuiMessage !== genuiMessage) {
      reply = { genuiTurn, genuiMessage, channels: new Map(), choices: [], revision: 0 };
      replies.set(parts[0], reply);
    }
    record = { ...identity(figure, parts), hash, draft, reply, sent: new Map(), sending: new Set() };
    if (previous?.draft && !moved) record.handle = previous.handle;
    else previous?.handle?.dispose();
    blocks.set(figure, record);
  }
  restore(figure, record);
  const wanted = theme();
  if (record.theme === wanted || record.sandbox) return;
  record.drawing = true;
  const source = figure.querySelector("[data-genui-source]").textContent;
  try {
    if (figure.dataset.genuiKind === "sandbox") {
      const { mountSandbox } = await import("../genui/jsx-sandbox.js");
      if (!canvas.isConnected) return;
      record.handle = mountSandbox(canvas, source);
      record.sandbox = true;
      return;
    }
    let spec;
    let problem;
    try {
      spec = parseUiSource(source);
    } catch (error) {
      const preview = previewUiSource(source);
      problem = fallback(`JSON 解析失败：${error.message}`, source);
      if (!preview) {
        record.handle?.dispose();
        record.handle = undefined;
        canvas.replaceChildren(problem);
        return;
      }
      spec = JSON.parse(preview);
    }
    const { renderUi } = await loadRenderer();
    if (!canvas.isConnected) return;
    const values = record.handle?.values();
    const draftEdits = record.handle?.draftEdits;
    const refocus = rememberFocus(canvas);
    record.handle?.dispose();
    record.handle = undefined;
    record.handle = await renderUi(canvas, spec, {
      values,
      draftEdits,
      saved: record.saved,
      channels: record.reply.channels,
      sent: record.sent,
      sending: record.sending,
      draft: draft || Boolean(problem),
      onSend: sender(canvas, record)
    });
    record.saved = undefined;
    if (problem) canvas.append(problem);
    refocus?.();
  } catch (error) {
    canvas.replaceChildren(fallback(error.message, source));
  } finally {
    record.drawing = false;
    record.theme = wanted;
    if (!canvas.isConnected) {
      record.handle?.dispose();
      record.handle = undefined;
      record.theme = undefined;
    } else if (record.again || wanted !== theme()) {
      record.again = false;
      const current = canvas.closest("[data-genui]");
      if (current) void draw(current);
    }
  }
}

/** Move a removed block's drawn view into its replacement in the same reply. */
function adopt(figure, removed) {
  if (!removed.size || !figure.isConnected || blocks.has(figure)) return;
  const parts = answerParts(figure);
  const { turnId, message, block, ordinal } = identity(figure, parts);
  for (const old of removed) {
    const record = blocks.get(old);
    if (old.isConnected || !record || record.turnId !== turnId || record.message !== message) continue;
    // The very last chunk may close both the fence and the reply. Carry the
    // draft into that slot even when no intermediate closed fence was drawn.
    if (
      record.block !== block &&
      !(record.draft && turnId && record.ordinal === ordinal && figure.dataset.genuiKind === "ui")
    )
      continue;
    figure.querySelector("[data-genui-canvas]").replaceWith(old.querySelector("[data-genui-canvas]"));
    blocks.delete(old);
    blocks.set(figure, record);
    replies.set(parts[0], record.reply);
    removed.delete(old);
    return;
  }
}

export function installGenuiBlocks(root) {
  const target = root.body || root;
  // Settling an answer removes its old article before the mutation observer
  // can move the live canvas. Restore only that same control if it moved.
  target.addEventListener("focusout", (event) => {
    if (event.relatedTarget) return;
    const field = event.target;
    const figure = field.closest("[data-genui]");
    if (!figure) return;
    requestAnimationFrame(() => {
      if (!figure.isConnected && field.isConnected && document.activeElement === document.body)
        field.focus({ preventScroll: true });
    });
  });
  let scheduled = false;
  const removed = new Set();
  const dirty = new Set();
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      for (const figure of removed) {
        if (figure.isConnected && figure.hasAttribute("data-genui")) continue;
        blocks.get(figure)?.handle?.dispose();
        blocks.delete(figure);
      }
      removed.clear();
      for (const figure of dirty)
        if (figure.isConnected && figure.hasAttribute("data-genui")) void draw(figure);
      dirty.clear();
    });
  };
  const collect = (node, into) => {
    if (node.nodeType !== 1) return;
    if (node.matches("[data-genui]")) into.add(node);
    else for (const figure of node.querySelectorAll("[data-genui]")) into.add(figure);
  };
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.attributeName === "data-genui" && !record.target.hasAttribute("data-genui"))
          removed.add(record.target);
        else collect(record.target, dirty);
        continue;
      }
      for (const node of record.removedNodes) collect(node, removed);
      for (const node of record.addedNodes) collect(node, dirty);
    }
    if (!dirty.size && !removed.size) return;
    for (const figure of dirty) adopt(figure, removed);
    schedule();
  }).observe(target, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-genui", "data-genui-turn", "data-genui-message", "data-genui-choices"]
  });
  const all = () => {
    collect(target, dirty);
    schedule();
  };
  new MutationObserver(all).observe(document.documentElement, {
    attributeFilter: ["data-theme", "data-appearance"]
  });
  all();
}
