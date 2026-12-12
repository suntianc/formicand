---
name: task-routing
description: Choose how to change project code and when to delegate. Load before an edit or delegation.
metadata:
  summary-zh: 判断任务该走哪个流程、用哪些技能
  summary-en: Pick the flow and skills for a task
---

# Task routing

Questions, diagnosis and reviews need no development record. Answer from evidence. Change code only if asked. Handle documents, one-off scripts and file operations directly. Follow an explicit user choice of directory or worktree.

## Direct — preview and adjust

For a small trial, visual adjustment, ongoing refinement or “do not commit”, call `project_development` with `action: "direct"` in a Git project. Skip the ledger, tickets and delivery skills. Use only `direct.directory`. On return, inspect the current diff against `baseCommit`, keep earlier and unrelated edits intact, and continue the same work. If an open development already owns the change use its checkout instead.

Verify what changed, preview the result where possible, and call `preview_direct` with `checks` (each `{name, command, exitCode, output}`). Report the result and any checks still needed. Leave the work uncommitted. Repeat for further adjustments.

When asked to deliver the draft, use the formal flow below with `promote_direct` instead of `create`. It transfers the checkout to Quick. Recheck the final change. Preserve user limits on committing, merging or publishing across upgrades. If the preview flags independent review, arrange it before delivery. A preview-only request ends at the preview.

## Formal delivery

Load `requirement-delivery`. Choose Quick for a complete feature or fix that can be checked as one change, even across files. Choose Full for independently accepted stages or work too large to verify as one change. Use `to-spec` and `to-tickets` on Full. Load `implement` for implementation. Request independent review for project rules, permissions, persisted formats or when the user asks.

Reproduce bugs before fixing them. Load `diagnosing-bugs` for unclear failures. Use `grill-with-docs` for unresolved scope, `domain-modeling` for project vocabulary and decisions, and `codebase-design` for module design, as needed.

## Delegating

- Each collaborator costs time and money; each handoff loses context. Write code yourself. Delegate reading that returns a short answer (code, logs, documents), an independent check of risky work, or parallel parts (on a requirement, whole tickets only).
- One delegation is one result checkable on its own. Brief it as a colleague who has not seen this conversation: goal, scope, question, input paths, what to hand back and how to tell it is right; never forward the user's broad request as is.
- `call_subagent` returns a callId at once; the result arrives as a callback. Keep working or end the turn; `wait_for_subagents` only when this turn needs the result.
- Send independent delegations in one turn; when one needs another's result, declare `dependsOn` instead of waiting.
- Never let two collaborators repeat work or edit the same file. To exchange findings, give each the other's callId; they use `send_peer_message`.
- An independent check is `role=reviewer` given the candidate and its evidence, not the author's account.
- A collaborator's "succeeded" means it finished running: check its conclusions, paths and tests before use. To redirect it while it runs, use `send_subagent_message`.
- A collaborator's question carries a `questionId` and blocks it until answered or timed out. Answer once, promptly, with `send_subagent_message` (callId and questionId). After a timeout it goes on with the assumption it stated; judge its result by that.
- Call collaborators by `name` when talking to the user.
