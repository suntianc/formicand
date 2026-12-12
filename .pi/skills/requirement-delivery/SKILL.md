---
name: requirement-delivery
description: Develop a requirement in the user's Git project through an isolated checkout, independent review and the project's shared merge entry. Use when the user asks for a feature, fix or change that should be recorded, reviewed and merged as a requirement.
metadata:
  summary-zh: 在隔离副本里开发需求，审查后合入
  summary-en: Develop a requirement in an isolated checkout, then review and merge it
---

# Requirement delivery

`project_development` keeps the record, tickets, reviews and merge; every result carries `next`, the step the program expects. Follow it. Results are brief: they say what the call changed. `get` with `full: true` returns the whole record with its tickets, reviews, merges, diff and delivery.

Use `project_ledger lookup` with the user's words. Reuse the owning feature even if named differently, use misc for changes no feature owns, and create only a missing feature. Read its `context` for current rules. Call `create` or, for a Direct draft, `promote_direct` with the same fields (Quick). Keep any no-commit or no-merge instruction. When the requirement already has an open development, `create` returns it instead (`continued: true`) and prepares its checkout on this machine; continue it. Work happens in the record's checkout, never the user's working tree.

## Choosing the route

- `quick` is the default, also when the work has several parts. Write the whole change, review the diff and commit it. For reproducible local checks use `request_merge` with `selfCheck: true` and `mergeChecks` including setup. The backend runs them against a clean checkout and verifies again if the target moves. For external state, separate clean installs, remote execution or manual checks, supply actual `checks` and `mergeChecks` instead. The program refuses your own checks when the change touches a path the project's `AGENTS.md` lists under "Independent review"; then `freeze_candidate` sends it to an independent Reviewer, who only checks the candidate against the criteria; you fix what it finds.
- `full` is for work too large to check as one change, or that the user wants to accept part by part. Freeze technical splits directly within the agreed scope. Ask about scope trade-offs only. You write them yourself, one at a time: `start_ticket` opens a ticket's own checkout. Give an Executor only a ticket that can be built beside yours without touching it. Review risky tickets independently. For low-risk tickets you write yourself within scope and with executable criteria, check the diff and use `integrate_ticket` with `selfCheck: true`. Each integration runs in a fresh checkout. Include required setup in `mergeChecks` before tests. Protected paths require independent review. A final independent review covers the whole requirement.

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

Report changed business rules in `ledger.summary`, and changed scope in `ledger.description`. History defaults to the requirement title. Run checks in read-only mode for tracked files, the index and HEAD. Use a frozen dependency install and check-only formatting. Untracked reports and caches can stay in the disposable checkout. Supply self-contained `mergeChecks` for a fresh checkout including required dependency setup. On a setup failure fix the command and retry the same candidate. For a code defect change the candidate and recheck. For a conflict reconcile the latest target first. The result wakes you. Do not poll or repeat an unexplained failure.

A requirement is done only when merged. Report what changed, the evidence (checks, review, merge commit) and what is left open; from `get` with `full: true`, its `reviewReport` gives each dismissal and change of approach with its reason, and how many suggestions were left.

## Actions and their parameters

Records:

- `create`: `requirementId`, `request` (the user's own words naming the feature, kept as an alias when lookup would not have found it by them), `goal` (what this development must achieve; on `full`, its spec), `completionCriteria` (observable conditions that make it done), `route` (`quick` or `full`). `continues`: a withdrawn development the user wants back; a retired requirement becomes active again.
- `get`: `developmentId`; `full: true` for everything.
- `query`: this conversation's developments.
- `update`: `developmentId`, `expectedRevision` (from the last read; a stale value is refused), and any of `goal`, `completionCriteria`, `route`.
- `pause`, `withdraw`: `developmentId`, `expectedRevision`, `reason` (why the user stopped, in their terms; shown to the user and when the feature comes up again). `resume`: `developmentId`, `expectedRevision`.

Tickets (`full` route):

- `propose_tickets`: `developmentId`, `tickets`: drafts with ids like `01`, `02`, each with `ticketId`, `title`, `scope` (paths or directories it is meant to change; the Reviewer judges any file changed outside them), `criteria` (each `{text, command}` or `{text, manual}`, `manual` saying why no command can check it), `preserve`, `outOfScope`, `dependsOn` (ticket ids that must be merged first). They replace earlier unconfirmed drafts; confirmed tickets stay. Set `technicalSplit: true` for implementation details within agreed criteria. Omit it for scope decisions and pending drafts to use the confirmation card.
- `revise_ticket`: `developmentId`, `ticketId`, `changes` (only the fields that change), `reason`. The user confirms the change on a card.
- `start_ticket`: `developmentId`, `ticketId`: opens the ticket's own checkout for you to write it.
- `integrate_ticket` takes `developmentId`, `ticketId` and `mergeChecks` (ordered `{name, command}` entries). Each ticket runs in a fresh checkout of the combined changes without installed dependencies or local build outputs. Put necessary setup first (e.g. `npm ci` for a project using package-lock.json), then any build and the affected modules’ tests. Run the whole suite only for shared changes such as models, migrations, dependency locks or build configuration. The ticket’s own acceptance commands run after `mergeChecks`. Keep HEAD, the index and tracked files unchanged. Only a successful check advances the requirement checkout.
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

- `request_merge`: `developmentId`; for Quick choose either `selfCheck: true` with executable `mergeChecks`, or `checks` (each `{name, command, exitCode, output}`) when you checked a `quick` change yourself, with `basis` if more needs saying; `mergeChecks` (commands to run on the target-plus-candidate version; omit to reuse the recorded checks); optional `ledger` (`summary`, `description`, or a custom one-line `history`). An explicit `retro` may document pitfalls or register improvements for later. Never start another requirement without a request.
- `apply_merge`: on the backend that owns the target, applies merge requests other machines left waiting.
