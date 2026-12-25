import { agentAvatar } from "../agent-names.js";
import { fileIcon } from "../ui/file-icons.js";
import { icon } from "../ui/icons.js";
import { ui } from "../ui/language.js";
import { escapeHtml as esc } from "../ui/html.js";

/**
 * The parts of a requirement both the work entry's panel and the observation
 * detail draw: the phase, completion criteria, the change and the
 * row that folds a long list. Each list folds by a key the caller keeps in
 * `unfolded`, and a `[data-unfold]` press toggles that key.
 */

// A list longer than this shows its first few rows and folds the rest.
export const FLAT_LIMIT = 5;
export const FOLDED_ROWS = 3;

/** Snapshot of a saved update at the end of a round. Only two consecutive
 * acknowledged versions can identify an addition, including after a reload. */
export function criteriaReceipt(records) {
  const current = records.findLast((entry) => entry.changed);
  if (!current) return "";
  const previous = records.findLast(
    (entry) => entry.id === current.id && entry.revision === current.revision - 1
  );
  const before = previous && new Set(previous.criteria.map((text) => text.trim()));
  const rows = current.criteria.map((text) => {
    const added = before && !before.has(text.trim());
    return `<li${added ? ' class="is-added"' : ""}><span aria-hidden="true">${added ? icon("plus") : ""}</span><span>${esc(text)}</span>${added ? `<small>${ui("新增")}</small>` : ""}</li>`;
  });
  const overflow =
    rows.length > FLAT_LIMIT
      ? `<details><summary>${ui("查看全部")} · ${rows.length}</summary><ul>${rows.slice(FOLDED_ROWS).join("")}</ul></details>`
      : "";
  return `<section class="criteria-receipt" aria-label="${ui("完成标准")}" data-view-key="criteria-${esc(current.id)}-${current.revision}"><header>${icon("file-text")}<strong>${esc(current.title)}</strong><span>v${current.revision}</span></header><h3>${ui("完成标准")}</h3><ul>${(overflow ? rows.slice(0, FOLDED_ROWS) : rows).join("")}</ul>${overflow}</section>`;
}

/**
 * The change a requirement's records show, once it has a commit of its own. Until
 * then the only commit to read is the one its work starts from.
 */
export const committedChange = (diff) => (diff && diff.head !== diff.base ? diff : undefined);

export const shortCommit = (commit) => (typeof commit === "string" ? commit.slice(0, 8) : "");

/** Keep the group compact. The adjacent label retains the full list of names. */
export function stepPortraits(step, taskId) {
  const ids = step?.agentIds ?? [];
  if (!ids.length) {
    if (step?.id !== "review") return "";
    // The review can start before a Reviewer is assigned. Use the team portrait until then.
    return '<span class="agent-avatar is-team" aria-hidden="true" style="--avatar-dark: url(/assets/brand/team.webp); --avatar-light: var(--avatar-dark)"></span>';
  }
  const portraits = ids
    .slice(0, 3)
    .map((id) => agentAvatar(id, taskId))
    .join("");
  return ids.length === 1 ? portraits : `<span class="rp-portraits">${portraits}</span>`;
}

/** The phase in words over a row of dots, one per step. */
export function phaseMarkup(progress, taskId, { handoff = false } = {}) {
  const current = progress.steps.find((step) => step.state === "current" || step.state === "blocked");
  const tone = progress.paused ? "paused" : progress.waiting ? "waiting" : (current?.state ?? "settled");
  const meta = current?.meta || (current?.id === "review" ? "Reviewer" : "");
  const action = handoff
    ? `<button type="button" class="rp-handoff" data-open-handoff aria-haspopup="dialog" aria-label="${esc(ui("查看交接记录"))}" title="${esc(ui("查看交接记录"))}">${icon("arrow-up-right")}</button>`
    : "";
  const status = `<div class="rp-status" data-tone="${esc(tone)}"><span class="rp-status-dot" aria-hidden="true"></span><span class="rp-status-label">${esc(
    ui(progress.label)
  )}</span>${stepPortraits(current, taskId)}${meta ? `<span class="rp-status-meta" title="${esc(meta)}">${esc(meta)}</span>` : ""}${action}</div>`;
  return `<div class="rp-phase">${status}<ol class="rp-stepper" data-stage="${esc(progress.stage)}"${
    progress.paused ? ' data-paused="true"' : ""
  } aria-label="${ui("需求阶段")}">${progress.steps
    .map((step) => {
      const node =
        step.state === "done"
          ? `<span class="rp-node">${icon("check")}</span>`
          : step.state === "pending"
            ? `<span class="rp-node is-pending"></span>`
            : `<span class="rp-node is-current"><span class="rp-pulse"></span></span>`;
      const active = step.state === "current" || step.state === "blocked";
      const label = ui(step.label);
      return `<li class="rp-step" data-step="${esc(step.id)}" data-state="${esc(step.state)}"${
        active ? ' aria-current="step"' : ""
      } title="${esc(
        [label, step.meta].filter(Boolean).join(" · ")
      )}">${node}<span class="rp-step-label">${esc(
        label
      )}</span><span class="rp-step-meta">${esc(step.meta)}</span></li>`;
    })
    .join("")}</ol></div>`;
}

/** The row that unfolds the rest of a list. */
export function foldRow(unfolded, key, label, hidden) {
  const open = unfolded.has(key);
  return `<button type="button" class="rp-fold" data-unfold="${esc(key)}" aria-expanded="${open}">${icon(
    open ? "chevron-up" : "chevron-down"
  )}<span>${esc(open ? ui("收起") : label.replace("{count}", String(hidden)))}</span></button>`;
}

/** A list's rows as shown: all of a short list, the first `keep` of a long folded one. */
export function foldedRows(unfolded, key, rows, keep = FLAT_LIMIT, label = ui("其余 {count} 条")) {
  if (rows.length <= FLAT_LIMIT) return { shown: rows, fold: "" };
  const open = unfolded.has(key);
  return {
    shown: open ? rows : rows.slice(0, keep),
    fold: foldRow(unfolded, key, label, rows.length - keep)
  };
}

/** The section heading, with an optional count at its end. */
export function sectionHead(label, count = "", { end = false, done = false } = {}) {
  return `<div class="rp-section-head"><h3 class="rp-label">${esc(label)}</h3>${
    count === ""
      ? ""
      : `<span class="rp-count${end ? " is-end" : ""}${done ? " is-done" : ""}">${esc(count)}</span>`
  }</div>`;
}

export function criteriaMarkup(criteria, unfolded, attributes = "") {
  if (!criteria.length) return "";
  const met = criteria.filter((entry) => entry.checked).length;
  const { shown, fold } = foldedRows(unfolded, "criteria", criteria);
  return `<section class="rp-section"${attributes}>${sectionHead(
    ui("完成标准"),
    `${met} / ${criteria.length}`,
    {
      end: true,
      done: met === criteria.length
    }
  )}<ul class="rp-checks">${shown
    .map(
      (entry) =>
        `<li class="rp-check" data-checked="${entry.checked}" title="${esc(entry.text)}">${icon(
          "circle-check"
        )}<span>${esc(entry.text)}</span></li>`
    )
    .join("")}</ul>${fold}</section>`;
}

/**
 * The candidate commit and its files. A long change leads with the files that
 * changed most. Where `open` is false the rows are read-only: no diff, no file.
 */
export function changesMarkup({
  files = [],
  commit = "",
  unfolded,
  summary = false,
  open = true,
  attributes = ""
}) {
  if (!files.length && !commit) return "";
  const long = files.length > FLAT_LIMIT;
  const shown =
    long && !unfolded.has("diff")
      ? [...files]
          .sort(
            (a, b) => Number(b.additions) + Number(b.deletions) - (Number(a.additions) + Number(a.deletions))
          )
          .slice(0, FOLDED_ROWS)
      : files;
  const tag = open ? "button" : "div";
  return `<section class="rp-section${summary ? " rp-change-detail" : ""}"${attributes}>${
    summary ? "" : sectionHead(ui("改动"), files.length ? String(files.length) : "")
  }<div class="rp-diff-card">${
    commit
      ? `<div class="rp-diff-commit">${icon("git-commit")}<span>${ui`候选 ${commit}`}</span><span class="rp-spacer"></span>${
          open && files.length && !summary
            ? `<button type="button" class="rp-link" data-open-diff>${ui("查看 diff")}${icon("arrow-up-right")}</button>`
            : ""
        }</div>`
      : ""
  }${shown
    .map(
      (file) =>
        `<${tag}${open ? ` type="button" data-open-file="${esc(file.path)}"` : ""} class="rp-diff-file${
          open ? "" : " is-static"
        }" title="${esc(file.path)}"><span class="rp-file">${fileIcon(file.path)}<span class="rp-file-name">${esc(
          file.path
        )}</span></span><span class="rp-spacer"></span><span class="rp-add">+${
          Number(file.additions) || 0
        }</span><span class="rp-del${Number(file.deletions) ? " has-lines" : ""}">−${Number(file.deletions) || 0}</span></${tag}>`
    )
    .join(
      ""
    )}${long ? foldRow(unfolded, "diff", ui("其余 {count} 个"), files.length - FOLDED_ROWS) : ""}</div></section>`;
}
