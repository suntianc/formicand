import { ui } from "./language.js";
import { icon } from "./icons.js";
import { copyFromButton } from "./copy.js";
import { renderDiffSplit } from "../rich-blocks.js";

/** A rendered table back to Markdown, cell text only. */
function tableMarkdown(table) {
  const cell = (node) => {
    const content = node.cloneNode(true);
    for (const icon of content.querySelectorAll('[aria-hidden="true"]')) icon.remove();
    return content.textContent.trim().replace(/\|/g, "\\|").replace(/\n+/g, " ");
  };
  const rows = [...table.rows].map((row) => `| ${[...row.cells].map(cell).join(" | ")} |`);
  if (!rows.length) return "";
  const columns = table.rows[0].cells.length;
  return [rows[0], `| ${Array(columns).fill("---").join(" | ")} |`, ...rows.slice(1)].join("\n");
}

// Tool previews keep the remaining lines out of the DOM. Retain their source
// only for the lifetime of the mounted block, for copy and side-by-side view.
const toolSources = new WeakMap();
export function setToolBlockSource(block, source) {
  toolSources.set(block, source);
}
function blockText(block) {
  if (toolSources.has(block)) return toolSources.get(block);
  const table = block.querySelector("table");
  if (table) return tableMarkdown(table);
  if (block.classList.contains("terminal-block")) {
    const lines = [...block.querySelectorAll(".terminal-line")].map((line) => line.textContent);
    return lines.join("\n") + (block.dataset.terminalTrailingNewline ? "\n" : "");
  }
  const code = block.querySelector("[data-copy-text]") || block.querySelector("code");
  return code?.dataset.copyText ?? code?.textContent ?? "";
}

/* Mermaid ------------------------------------------------------------------ */

let mermaidLoad;
function loadMermaid() {
  mermaidLoad ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/assets/mermaid/generated/mermaid.min.js";
    script.async = true;
    script.onload = () => (window.mermaid ? resolve(window.mermaid) : reject(new Error("Mermaid missing")));
    script.onerror = () => {
      mermaidLoad = undefined;
      reject(new Error("Mermaid failed to load"));
    };
    document.head.append(script);
  });
  return mermaidLoad;
}

let diagramSequence = 0;
let configuredTheme;
async function drawDiagram(canvas) {
  const block = canvas.closest(".diagram-block");
  const sourceNode = block?.querySelector(".diagram-source code") || block?.querySelector("[data-copy-text]");
  const source = sourceNode?.dataset?.copyText ?? sourceNode?.textContent;
  if (!block || source === undefined) return;
  canvas.dataset.drawn = "pending";
  block.classList.remove("is-failed");
  try {
    const mermaid = await loadMermaid();
    const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    if (configuredTheme !== theme) {
      // Diagrams take the page's own tokens, so they read as part of the reply.
      const token = (name) => getComputedStyle(block).getPropertyValue(name).trim();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        fontFamily: getComputedStyle(block).fontFamily,
        themeVariables: {
          darkMode: theme === "dark",
          fontSize: "13px",
          background: token("--reply-block-fill"),
          primaryColor: token("--color-raised"),
          primaryTextColor: token("--ui-text"),
          primaryBorderColor: token("--ui-border-hover"),
          secondaryColor: token("--reply-block-fill"),
          tertiaryColor: token("--reply-block-fill"),
          lineColor: token("--ui-muted"),
          textColor: token("--ui-text"),
          mainBkg: token("--color-raised"),
          nodeBorder: token("--ui-border-hover"),
          clusterBkg: token("--reply-block-fill"),
          edgeLabelBackground: token("--reply-block-fill")
        },
        flowchart: { curve: "basis", padding: 12 }
      });
      configuredTheme = theme;
    }
    const { svg } = await mermaid.render(`formicand-diagram-${++diagramSequence}`, source);
    if (!canvas.isConnected) return;
    canvas.innerHTML = svg;
    canvas.dataset.drawn = theme;
    // eslint-disable-next-line no-restricted-syntax -- a diagram the model wrote may not parse; the block falls back to its source and says so
  } catch {
    if (!canvas.isConnected) return;
    canvas.dataset.drawn = "failed";
    canvas.innerHTML = `<p class="diagram-error">${icon("triangle-alert")}<span>${ui("图无法绘制，已显示源码")}</span></p>`;
    block.classList.add("is-failed");
  }
}

function drawPendingDiagrams(root) {
  const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  for (const canvas of root.querySelectorAll("[data-diagram-canvas]")) {
    const drawn = canvas.dataset.drawn;
    if (drawn === "pending" || drawn === "failed" || drawn === theme) continue;
    void drawDiagram(canvas);
  }
}

/* Zoom --------------------------------------------------------------------- */

function zoom(block) {
  const content = block.querySelector(".table-scroll, [data-diagram-canvas]");
  if (!content) return;
  const dialog = document.createElement("dialog");
  dialog.className = "block-zoom";
  dialog.setAttribute("aria-label", ui("放大查看"));
  dialog.innerHTML = `<div class="block-zoom-head"><span>${block.querySelector(".code-block-language")?.textContent || ""}</span><button type="button" class="code-block-action is-icon" data-zoom-close title="${ui("关闭")}" aria-label="${ui("关闭")}">${icon("close")}</button></div><div class="block-zoom-body"></div>`;
  const placeholder = document.createComment("zoom");
  content.replaceWith(placeholder);
  dialog.querySelector(".block-zoom-body").append(content);
  dialog.addEventListener("close", () => {
    placeholder.replaceWith(content);
    dialog.remove();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target.closest("[data-message-artifact], [data-file-ref]")) dialog.close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog || event.target.closest("[data-zoom-close]")) dialog.close();
  });
  document.body.append(dialog);
  dialog.showModal();
}

// Reconciliation inserts the final article just before removing the streaming
// one. Carry an explicit expansion across that swap, scoped to this reply.
function keepExpandedCode(records) {
  for (const { previousSibling: reply, removedNodes } of records) {
    if (!removedNodes.length || reply?.dataset?.answerKind !== "final") continue;
    for (const pending of removedNodes) {
      if (pending.dataset?.answerKind !== "pending") continue;
      const buttons = reply.querySelectorAll("[data-code-toggle]");
      pending.querySelectorAll(".live-answer [data-code-toggle]").forEach((button, index) => {
        const next = buttons[index];
        if (!next || button.getAttribute("aria-expanded") !== "true") return;
        if (next.dataset.uiOwned === button.dataset.uiOwned) next.replaceWith(button);
      });
    }
  }
}

/**
 * Behaviour for the blocks rendered Markdown carries (see rich-blocks.js):
 * copying, wrapping, expanding code and terminal output, switching and folding diffs,
 * showing a diagram's source, zooming, and drawing diagrams once they appear.
 * One listener serves every block wherever Markdown was rendered.
 */
export function installCodeBlockActions(root, { openFile } = {}) {
  root.addEventListener("click", async (event) => {
    const file = event.target.closest?.("[data-file-ref]");
    if (file) {
      openFile?.(file.dataset.fileRef, Number(file.dataset.fileLine) || undefined, {
        inApp: event.metaKey || event.ctrlKey
      });
      return;
    }
    const button = event.target.closest?.(
      "[data-code-copy], [data-code-wrap], [data-code-toggle], [data-terminal-more], [data-diff-view], [data-diff-collapse], [data-diagram-source], [data-block-zoom]"
    );
    const block = button?.closest(".code-block, .table-block");
    if (!block || button.tagName !== "BUTTON") return;
    if (button.hasAttribute("data-code-wrap")) {
      button.setAttribute("aria-pressed", String(block.classList.toggle("is-wrapped")));
    } else if (button.hasAttribute("data-code-toggle")) {
      const expanded = button.getAttribute("aria-expanded") !== "true";
      button.setAttribute("aria-expanded", String(expanded));
      button.querySelector("span").textContent = expanded ? ui("收起") : ui("展开全文");
      if (!expanded) button.scrollIntoView({ block: "nearest", behavior: "instant" });
    } else if (button.hasAttribute("data-terminal-more")) {
      const rest = block.querySelector("[data-terminal-rest]");
      const label = button.querySelector("span");
      button.dataset.moreLabel ??= label.textContent;
      rest.hidden = !rest.hidden;
      button.setAttribute("aria-expanded", String(!rest.hidden));
      label.textContent = rest.hidden ? button.dataset.moreLabel : ui("收起");
    } else if (button.hasAttribute("data-diff-view")) {
      const view = button.dataset.diffView;
      block.dataset.diffView = view;
      const split = block.querySelector(".diff-split");
      if (view === "split" && split && !split.childElementCount) {
        const code = block.querySelector(".diff-inline code");
        const raw = toolSources.get(block) ?? code?.dataset.copyText ?? "";
        split.innerHTML = renderDiffSplit(raw, "", Number(code?.dataset.diffLimit));
      }
      block.querySelector(".diff-inline").hidden = view !== "inline";
      if (split) split.hidden = view !== "split";
      for (const option of block.querySelectorAll("button[data-diff-view]"))
        option.setAttribute("aria-pressed", String(option === button));
    } else if (button.hasAttribute("data-diff-collapse")) {
      const collapsed = block.classList.toggle("is-collapsed");
      button.setAttribute("aria-expanded", String(!collapsed));
      button.title = collapsed ? ui("展开改动") : ui("折叠改动");
    } else if (button.hasAttribute("data-diagram-source")) {
      button.setAttribute("aria-pressed", String(block.classList.toggle("shows-source")));
    } else if (button.hasAttribute("data-block-zoom")) {
      zoom(block);
    } else await copyFromButton(button, blockText(block));
  });
  // Diagrams are drawn after their block lands in the page, wherever that is.
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      drawPendingDiagrams(root);
    });
  };
  const target = root.body || root;
  const hasDiagram = (records) =>
    records.some((record) =>
      [...record.addedNodes].some(
        (node) =>
          node.nodeType === 1 &&
          (node.matches?.("[data-diagram-canvas]") || node.querySelector?.("[data-diagram-canvas]"))
      )
    );
  new MutationObserver((records) => {
    keepExpandedCode(records);
    if (hasDiagram(records)) schedule();
  }).observe(target, { childList: true, subtree: true });
  new MutationObserver(schedule).observe(document.documentElement, { attributeFilter: ["data-theme"] });
  schedule();
}
