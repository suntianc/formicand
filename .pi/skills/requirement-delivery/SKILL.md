---
name: requirement-delivery
description: "Change code in the user's Git project: Direct previews, and requirements recorded in the ledger, developed in an isolated checkout and merged through the project's merge entry. Load before changing project code."
metadata:
  summary-zh: 改项目代码：试改预览，或登记需求后在副本里开发并合入
  summary-en: Change project code as a preview or a recorded, merged requirement
---

# Changing project code

Questions and diagnosis need no record: answer from evidence and change code only when asked. Edit documents, one-off scripts and other files in place. Follow an explicit user choice of directory or worktree. Keep any no-commit, no-merge or no-publish limit the user set across turns.

## Direct preview

For a small trial, a visual tweak, ongoing refinement or "don't commit": `project_development` `direct`. Your file and command tools then work in its directory. Check what changed, preview it where possible, call `preview_direct` with the checks you ran and leave it uncommitted. When the user asks to deliver it, `promote_direct` with the fields of `create` and continue at step 5 below.

## Delivering a requirement

1. `project_ledger lookup` with the user's words. It lists candidate features and any open development; when one is open for this work, `create` continues it.
2. Investigate read-only in the project directory until you know the cause or the shape of the change and the files it touches. Reproduce a bug before fixing it.
3. Settle the owner: `lookup` with `paths`, the files you will change, lists the features whose earlier merges touched them. Reuse the owning feature even when it is named differently; use misc for changes no feature owns; create a feature only when none owns it. Read its `context` for current rules.
4. `create` with `goal` and `completionCriteria`. Your file and command tools now work in the record's checkout, which starts from the code you investigated.
5. Implement, verify and commit in the requirement checkout. When delegating changes, pass its `developmentId`, then inspect and integrate the results. Complete any required independent review before requesting a merge.
6. For self-check, use `request_merge` with `selfCheck: true` and self-contained `mergeChecks`. Include setup (such as `npm ci`), build and affected tests. The backend runs them on a clean checkout and again if the target moves. For manual checks or checks relying on external state, submit the `checks` you ran on the committed candidate and omit `selfCheck`. For independent review follow the section below.

The merge result wakes you. Do other work or end the turn without polling. Fix setup errors in the command, fix defects in the checkout and resolve conflicts against the latest target.

A requirement is done only when merged. Report what changed, the evidence and what is left open.

## Independent review

Respect a user request for independent review. The program also requires it for paths listed under independent review in the project's baseline `AGENTS.md`. Once a review has started, keep that route.

Use `freeze_candidate`, then `call_subagent` with `role=reviewer` and the `reviewId`. Fix confirmed defects in the checkout, commit, `freeze_candidate` with `previousReviewId` and send the new candidate for review. Explain disputed findings in the re-review brief. If the Reviewer still disagrees, ask the user. Once approved, use `request_merge` with `mergeChecks` and omit `selfCheck` and `checks`.

## Scope and criteria

- Start from the smallest solution on the data and flows the project already has. Ask about omitted cases only when the answer affects the requested result.
- Robustness nobody asked for (concurrency, restarts, old records, retries) becomes a criterion only where the project already guards it.
- Say what is observed, when and where: "running `summarize.sh scores.csv` prints `total: 42`", not "totals are correct". Give each criterion a check command, or say how it is checked.
- A change to the agreed goal or criteria goes to the user first.

## When the user stops

`pause` work they may come back to and `withdraw` work they drop, each with their reason; ask when unclear. When lookup marks a feature retired, or `create` says the latest development was withdrawn, tell the user why it was dropped; once they confirm it is the same work, `create` with `continues`.

## Actions

- `direct`, `preview_direct`, `promote_direct`: the preview above.
- `create`: `requirementId`, `goal`, `completionCriteria`; `continues` for a withdrawn development the user wants back.
- `get` (`developmentId`; `full: true` for everything), `query` (this conversation's developments), `update` (`developmentId`, `expectedRevision`, `goal`, `completionCriteria`).
- `pause`, `withdraw`: `developmentId`, `expectedRevision`, `reason`. `resume`: `developmentId`, `expectedRevision`.
- `freeze_candidate`: `developmentId`; `previousReviewId` on a re-review. `attach_reviewer`: `reviewId`, `callId`, only when the Reviewer's callback says the program could not import it. `complete_review`: `reviewId`, `verdict` (`passed` or `failed`), `summary`, only for a custom Reviewer that answered in prose.
- `request_merge`: `developmentId`, `selfCheck` with `mergeChecks`, or `checks`; optional `ledger`: `summary` for changed business rules, `description` for changed scope, `history` for a custom one-line entry.
- `apply_merge`: on the backend that owns the target, applies merge requests other machines left waiting.
