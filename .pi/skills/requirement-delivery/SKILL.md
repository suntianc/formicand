---
name: requirement-delivery
description: "Read project history, try a Direct draft, register a feature or deliver a change. Load before changing project code. Choose the mode from the user's intended outcome."
metadata:
  summary-zh: 查项目历史、试改预览、登记功能或交付改动
  summary-en: Inspect history, preview a draft, register a feature or deliver a change
---

# Project work

Follow the current request, existing work and earlier limits, including the chosen directory, commit, merge and publication scope. Size and file count do not decide the workflow. A question pauses new changes without discarding the checkout. Keep unrelated goals separate. Edit standalone files in place.

Use `enable_tools` to restore a known group when needed. Load this skill with the new mode for different instructions. A commit request by itself means check and commit the agreed changes on the current working branch, then stop.

## Reading the project

Use `project_read` to investigate. `lookup` accepts the user's words in `request` or changed `paths`. Read the owning feature's `context` and use `development_query` or `development_get` for status. Stop after answering a question.

For registration alone, check existing titles, aliases, rules, history and misc first. Only for a distinct missing long-lived feature, enable `project_create` and register a concise title and description. Aliases are alternative feature names. A failed search or a weak match needs investigation. Stop after registration without starting development. For requested ledger or board maintenance enable `project_admin`.

## Direct preview

Use `project_preview` with `direct` to open or continue the selected draft. Give it a short `title`. For a separate trial, use `direct` with `draftId` set to `new` before writing. To resume an earlier goal, use `direct` with `draftId` set to `list` to identify the right draft, then call `direct` with that ID. Check the selected checkout before writing or promoting. A question alone leaves the draft unchanged. Work in its directory. Verify the change and show it with `preview_direct` and the checks you ran. Continue refinements in the same draft. Leave it uncommitted unless asked to commit. Keep the draft and its commits for handoff. For a later request to deliver, load this skill with mode `development`.

## Delivering a requirement

1. Check for the current draft or an open development for this goal. For an implementation request go straight to delivery. Use `project_read lookup` with the user's words.
2. Investigate read-only until you know the cause or shape of the change. Reproduce bugs. Look up the affected paths to find previous merges. Shared files are clues. Check feature meaning, aliases, history and `context` even when titles differ.
3. Reuse the owner, including `misc` for unowned changes. Register a feature as above only when genuinely missing, then read its context. Resolve ambiguity from evidence and ask only if it changes ownership.
4. Use `project_development` with the selected `requirementId`. Continue the same open development or `resume` a paused one when requested. Hand off a Direct draft with `promote_direct`, keeping its base, edits and commits. If a development already exists, compare both checkouts before integrating the draft. After an interrupted handoff inspect the record and both directories first. With no draft or open work use `create` to start one development.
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

- `create` and `promote_direct` take `requirementId`, `goal`, `completionCriteria` and optionally `continues` for withdrawn work the user wants back.
- `get` (`developmentId`; `full: true` for everything), `query` (this conversation's developments), `update` (`developmentId`, `expectedRevision`, `goal`, `completionCriteria`).
- `pause`, `withdraw`: `developmentId`, `expectedRevision`, `reason`. `resume`: `developmentId`, `expectedRevision`.
- `freeze_candidate`: `developmentId`; `previousReviewId` on a re-review. `attach_reviewer`: `reviewId`, `callId`, only when the Reviewer's callback says the program could not import it. `complete_review`: `reviewId`, `verdict` (`passed` or `failed`), `summary`, only for a custom Reviewer that answered in prose.
- `request_merge`: `developmentId`, `selfCheck` with `mergeChecks`, or `checks`; optional `ledger`: `summary` for changed business rules, `description` for changed scope, `history` for a custom one-line entry.
- `apply_merge`: on the backend that owns the target, applies merge requests other machines left waiting.
