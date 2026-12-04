---
name: requirement-delivery
description: Develop a requirement in the user's Git project through an isolated checkout, independent review and the project's shared merge entry. Use when the user asks for a feature, fix or change that should be recorded, reviewed and merged as a requirement.
metadata:
  summary-zh: 在隔离副本里开发需求，审查后合入
  summary-en: Develop a requirement in an isolated checkout, then review and merge it
---

# Requirement delivery

`project_development` keeps the record, tickets, reviews and merge; every result carries `next`, the step the program expects. Follow it. Results are brief: they say what the call changed. `get` with `full: true` returns the whole record with its tickets, reviews, merges, diff and delivery.

Start with `create` for the feature `project_ledger lookup` settled. When the requirement already has an open development, `create` returns it instead (`continued: true`) and prepares its checkout on this machine; continue it. Work happens in the record's checkout, never the user's working tree.

## Choosing the route

- `quick` is the default, also when the work has several parts. You write the whole change in the checkout yourself, commit it, check it, and `request_merge` with `checks`, the checks you ran. The program refuses your own checks when the change touches a path the project's `AGENTS.md` lists under "Independent review"; then `freeze_candidate` sends it to an independent Reviewer, who only checks the candidate against the criteria; you fix what it finds.
- `full` is for work too large to check as one change, or that the user wants to accept part by part. The spec becomes tickets the user confirms. You write them yourself, one at a time: `start_ticket` opens a ticket's own checkout. Give an Executor only a ticket that can be built beside yours without touching it. Each ticket is reviewed, then a final review covers the whole requirement.

When the target branch moves on, merge it in and check again (`sync_target` on `full`).

## When the user stops

`pause` work they may come back to and `withdraw` work they drop, each with their reason; ask when unclear. When lookup marks a feature retired, or `create` says the latest development was withdrawn, tell the user why it was dropped; once they confirm it is the same work, `create` with `continues`.

## Scope and acceptance criteria

- Start from the smallest solution built on the data and flows the project already has. Name the cases it leaves unhandled, then ask the user about them or put them in `outOfScope`.
- Robustness nobody asked for (concurrency, restarts, old records, retries) becomes a criterion only where the project already guards it.
- Say what is observed, when and where: "running `summarize.sh scores.csv` prints `total: 42`", not "totals are correct". Give each criterion a check command, or say how it is checked instead.
- Name the inputs that matter instead of "all" or "any".
- `preserve` lists behaviour that must keep working, so no criterion may require changing it.
- Confirmed criteria change only by the user's decision, recorded with `revise_ticket`.

## Review findings

When the Reviewer finishes, the program binds it to the review, imports its findings and lists them in its callback. Only a finding that cites a criterion, a regression, data loss, security or a project rule blocks; the rest are suggestions.

- Rule them all in one `rule_findings` call.
- Fix a right blocking finding yourself, in the checkout that holds the change; when an Executor wrote the ticket, through that Executor (`continueCallId` and `reviewId`). When it sits in code nobody asked for, remove that code.
- `dismiss` a wrong finding (`false_positive`), one outside the ask (`out_of_scope`) or one left for later (`deferred`), with a basis the user will read.
- Take a suggestion only when it is cheap and inside the scope; otherwise mention it to the user.
- A change to the agreed goal, criteria or trade-offs goes to the user first.

After two failed rework rounds, the program asks for `change_approach` on the failed review; choose it yourself and give the reason.

## Merging and reporting

`request_merge` carries `ledger`: rewrite the whole summary as the feature now behaves and the rules it keeps, since the next developer reads only this, and add one history line saying what changed. The merge runs in the background; its result wakes you, so do not poll it.

A requirement is done only when merged. Report what changed, the evidence (checks, review, merge commit) and what is left open; from `get` with `full: true`, its `reviewReport` gives each dismissal and change of approach with its reason, and how many suggestions were left.

## Actions and their parameters

Records:

- `create`: `requirementId`, `request` (the user's own words naming the feature, kept as an alias when lookup would not have found it by them), `goal` (what this development must achieve; on `full`, its spec), `completionCriteria` (observable conditions that make it done), `route` (`quick` or `full`). `continues`: a withdrawn development the user wants back; a retired requirement becomes active again.
- `get`: `developmentId`; `full: true` for everything.
- `query`: this conversation's developments.
- `update`: `developmentId`, `expectedRevision` (from the last read; a stale value is refused), and any of `goal`, `completionCriteria`, `route`.
- `pause`, `withdraw`: `developmentId`, `expectedRevision`, `reason` (why the user stopped, in their terms; shown to the user and when the feature comes up again). `resume`: `developmentId`, `expectedRevision`.

Tickets (`full` route):

- `propose_tickets`: `developmentId`, `tickets`: drafts with ids like `01`, `02`, each with `ticketId`, `title`, `scope` (paths or directories it is meant to change; the Reviewer judges any file changed outside them), `criteria` (each `{text, command}` or `{text, manual}`, `manual` saying why no command can check it), `preserve`, `outOfScope`, `dependsOn` (ticket ids that must be merged first). They replace earlier unconfirmed drafts; confirmed tickets stay. The user confirms them on a card.
- `revise_ticket`: `developmentId`, `ticketId`, `changes` (only the fields that change), `reason`. The user confirms the change on a card.
- `start_ticket`: `developmentId`, `ticketId`: opens the ticket's own checkout for you to write it.
- `integrate_ticket`: `developmentId`, `ticketId`, `mergeChecks` (`{name, command}`: the tests of the modules the ticket changes, run with its acceptance commands; the whole suite only when it changes something every module depends on, such as shared models, migrations, dependency locks or build configuration).
- `sync_target`: `developmentId`: merges the target branch's new commits into the requirement checkout, with no ticket of its own.

Review:

- `freeze_candidate`: `developmentId`; `ticketId` to review that ticket's checkout, or none once every ticket is in, for the final review; `previousReviewId` for a re-review of that review's findings and the new changes; `authorCallId` when an Executor wrote the candidate (its identity must differ from the Reviewer's); `kind` (`independent`, or `combined` for a final version); `mapping` on the final review, every round: one `{requirement, evidence}` row per completion criterion or plan requirement, evidence being the test, command or file on this checkout that shows it holds; rows are numbered M1, M2… and a blocking finding may cite one. `basis` says why it goes to a Reviewer when that is not obvious. Then delegate the Reviewer with `role=reviewer` and the `reviewId`.
- `attach_reviewer`: `reviewId`, `callId` (the finished Reviewer work item), only when the Reviewer's callback says the program could not import it. A running Reviewer is refused; a conclusion that breaks the review's rules is refused and leaves the review free for another Reviewer. Retrying the same call is safe.
- `record_finding`: only for a custom Reviewer that answers in prose: `reviewId`, `title`, `detail`, `location`, `blocking`, `findingBasis` (for a blocking one: the criterion id, or `regression`, `data_loss`, `security`, `project_rule`), `checks`, `rawFailure` (its verbatim failing output).
- `rule_findings`: `reviewId`, `rulings`: one `{findingId, decision, basis, category}` per finding. `decision` is `fix` (basis: how it is or will be fixed) or `dismiss` (basis: why it does not stand; `category` `false_positive`, `out_of_scope`, `deferred` when left for later and reported as not done, or `other`). A suggestion can only be picked up to fix. Findings of failed or drifted reviews stay rulable; a passed review is closed.
- `record_rework`: `reviewId`, `findingIds` (the findings this continuation fixed), `fromCallId` (the original Executor call), `continuationCallId` (the call `call_subagent` returned for `continueCallId`).
- `change_approach`: `reviewId` (the latest failed review, once its chain used its two rework rounds), `approach`, `basis` (why; for `deliver_partial`, what is left undone). `fresh_executor`: the ticket restarts with a new Executor. `revised_ticket`: `revise_ticket`, then a new round. `new_plan`: on the whole requirement's review, new fix tickets. `deliver_partial`: accept the failed review as it is, after dismissing what stays unfixed with `category: deferred`. Each of the first three is used once per chain.
- `complete_review`: `reviewId`, `verdict` (`passed` or `failed`: whether the fixed candidate meets the completion criteria), `summary` (the Reviewer's conclusion), `checks`.

Merge:

- `request_merge`: `developmentId`; `checks` (each `{name, command, exitCode, output}`) when you checked a `quick` change yourself, with `basis` if more needs saying; `mergeChecks` (commands to run on the target-plus-candidate version; omit to reuse the recorded checks); `ledger` (`summary`, the whole summary rewritten as the feature now is and its rules, or `summaryUnchanged` saying why it stays; `history`, one line on what this development changed; `description` when what the feature does, whom it serves or its scope changed, otherwise `descriptionUnchanged: true`); `retro` only when `next` asks for one (`pitfalls`: which entries in `docs/pitfalls/` were added, merged or removed, committed on top of the approved version and touching only that directory; or `nothing`: why there is nothing to keep; `improvements`: up to five `{title, content}` changes to the agents' environment that would stop a trap better than a pitfall, each becoming a ledger requirement to develop after this merge). A retry reuses the earlier request's ledger.
- `apply_merge`: on the backend that owns the target, applies merge requests other machines left waiting.
