import { agentAvatar, agentDisplayName } from "../agent-names.js";
import { ui } from "../ui/language.js";
import { icon } from "../ui/icons.js";
import { escapeHtml as esc } from "../ui/html.js";
import { createModal } from "../ui/modal.js";
import { reconcileMarkup } from "../ui/reconcile.js";
import { shortCommit, stepPortraits } from "./requirement-sections.js";

export function hasHandoff(progress) {
  return !progress.paused && !progress.waiting && ["review", "rework", "delivered"].includes(progress.stage);
}

function stepName(step) {
  if (!step.agentIds) return step.meta;
  return step.agentIds.map((id) => (id === "main" ? "Main" : agentDisplayName(id))).join("、");
}

function member(step, taskId) {
  const role = step?.id === "development" ? "Executor" : step?.id === "review" ? "Reviewer" : ui("交付");
  const name = step ? stepName(step) || role : "Main";
  const avatar = step ? stepPortraits(step, taskId) : agentAvatar("main", taskId);
  return `<span class="handoff-member">${avatar}<span><strong title="${esc(name)}">${esc(name)}</strong><small>${name === role ? "" : esc(role)}</small></span></span>`;
}

function timeline(steps) {
  const current = steps.findIndex((step) => step.state === "current" || step.state === "blocked");
  const active = current < 0 ? steps.length - 1 : current;
  return `<ol class="handoff-line" style="--reached:${(active * 100) / (steps.length - 1)}%" aria-label="${esc(ui("需求阶段"))}">${steps
    .map((step, index) => {
      const name = stepName(step);
      return `<li data-state="${esc(step.state)}" style="left:${(index * 100) / (steps.length - 1)}%"${index === active ? ' aria-current="step"' : ""}><span>${esc(ui(step.label))}</span><small>${esc(name)}</small></li>`;
    })
    .join("")}</ol>`;
}

function detail({ records, progress, project, files }) {
  const { view, taskId, requirement } = records;
  const { stage, steps } = progress;
  const review = view.reviews?.at(-1);
  const stageIndex = steps.findIndex((step) => step.state === "current" || step.state === "blocked");
  const pad = (n) => String(n).padStart(2, "0");
  const delivered = stage === "delivered";
  const rework = stage === "rework";
  const executor = steps.find((step) => step.id === "development");
  const reviewer = steps.find((step) => step.id === "review");
  // Keep verbose findings and verdicts in the scrollable copy, even without a separate summary.
  const finding = review?.findings?.[0];
  const issue = finding?.title || review?.verdict?.summary;
  const title = delivered
    ? ui("改动已合入并交付。")
    : rework
      ? issue && issue.length <= 24
        ? issue
        : ui("审查退回，等待修正。")
      : ui("开发完成，交给审查。");
  const summary = delivered
    ? review?.verdict?.summary || requirement.title
    : rework
      ? [issue, finding?.detail || review?.drift]
          .filter((text, index, lines) => text && text !== title && lines.indexOf(text) === index)
          .join("\n") || requirement.title
      : view.plan?.basis || requirement.title;
  const commit = shortCommit(
    delivered
      ? view.delivery?.mergedCommit || view.diff?.mergedCommit
      : review?.candidate?.commit || view.diff?.candidateCommit
  );
  const time = Date.parse(delivered ? view.delivery?.mergedAt : review?.updatedAt);
  const stamp = Number.isFinite(time) ? new Date(time).toLocaleTimeString([], { hour12: false }) : "";
  const diff = view.diff?.files;
  const checks = review?.verdict?.checks;
  const facts = [
    [ui("改动文件"), diff?.length],
    [ui("交付物"), files.length],
    checks?.length
      ? [ui("通过的检查"), `${checks.filter((check) => check.exitCode === 0).length} / ${checks.length}`]
      : [ui("完成标准"), progress.criteria.length]
  ];
  const action = delivered && files.length ? "files" : diff?.length ? "diff" : "";
  const description = summary === title ? requirement.title : summary;
  const actionLabel = action === "files" ? ui("查看交付物") : ui("查看代码改动");
  return `<header class="handoff-head">${project ? `<span>${esc(project)}</span>${icon("chevron-right")}` : ""}<strong>${esc(requirement.title)}</strong><button type="button" data-handoff-close aria-label="${esc(ui("关闭"))}">${icon("close")}</button></header>
 <div class="handoff-main">
 <div class="handoff-art"><img draggable="false" src="/assets/brand/${delivered ? "overview" : "team"}.webp" width="630" height="630" alt=""/></div>
 <div class="handoff-info">
 <div class="handoff-stage"><strong>${esc(ui(progress.label))}</strong><span>${pad(stageIndex < 0 ? steps.length : stageIndex + 1)} / ${pad(steps.length)}</span></div>
 <h2 id="handoff-title">${esc(title)}</h2>
 <p class="handoff-summary" tabindex="0">${esc(description)}</p>
 <div class="handoff-record">
 <div class="handoff-people">${member(rework ? reviewer : executor, taskId)}<span class="handoff-arrow">${icon("chevron-right")}</span>${member(delivered ? null : rework ? executor : reviewer, taskId)}</div>
 <div class="handoff-meta"><span>${esc(stamp)}</span><span>${commit ? esc(delivered ? view.delivery?.targetBranch || ui("合入") : ui("候选 ").trim()) + " " + esc(commit) : ""}</span></div>
 </div>
 <dl class="handoff-facts">${facts.map(([name, count]) => `<div><dt>${esc(name)}</dt><dd>${esc(count ?? "—")}</dd></div>`).join("")}</dl>
 <div class="handoff-actions">${action ? `<button type="button" class="app-button is-primary" data-handoff-open="${action}">${esc(actionLabel)}</button>` : ""}<button type="button" class="app-button is-secondary" data-handoff-close>${esc(ui("返回会话"))}</button></div>
 </div></div>
 <footer>${timeline(steps)}</footer>`;
}

/** A full-window reading of the existing record. It never asks the backend to change phase. */
export function createRequirementHandoff({ openFiles, openDiff }) {
  let dialog, modal, identity;
  const close = () => modal?.close();
  function update(data) {
    if (!dialog || dialog.hidden) return;
    if (!data || data.records.requirement.requirementId !== identity || !hasHandoff(data.progress)) {
      modal.close({ restoreFocus: false });
      return;
    }
    const card = dialog.firstElementChild;
    card.dataset.stage = data.progress.stage;
    reconcileMarkup(card, detail(data));
  }
  function open(data) {
    if (!dialog) {
      dialog = document.createElement("div");
      dialog.className = "handoff-layer";
      dialog.hidden = true;
      dialog.innerHTML =
        '<section class="handoff" role="dialog" aria-modal="true" aria-labelledby="handoff-title"></section>';
      document.body.append(dialog);
      modal = createModal(dialog, null, {
        animateCard: false,
        onClose: () => {
          identity = undefined;
          dialog.firstElementChild.replaceChildren();
        }
      });
      dialog.addEventListener("click", (event) => {
        const control = event.target.closest("button");
        if (!control) return;
        const action = control.dataset.handoffOpen;
        close();
        if (action === "diff") openDiff();
        if (action === "files") openFiles();
      });
    }
    identity = data.records.requirement.requirementId;
    dialog.hidden = false;
    update(data);
    modal.open();
  }
  return { open, close, update };
}
