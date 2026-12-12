---
name: implement
description: Implement a piece of work from a ticket, a requirement's criteria or a spec, verify the result, and close it with a self-review. Use as Main on a requirement or one of its tickets, or as an Executor on a delegated ticket.
metadata:
  summary-zh: 按范围实现、验证并自查
  summary-en: Implement, verify and self-review a ticket or requirement
---

<!-- Adapted from mattpocock/skills (MIT), skills/engineering/implement at abeeaf9. Changes: the work comes from the brief or the development record instead of an issue tracker; skills load with load_skill; the self-review runs even when an independent Reviewer follows; checks follow the risk and scope of the change. -->

Implement the work in your brief: the ticket with its scope, acceptance criteria, `preserve` and `outOfScope`, or, as Main on a `quick` route, the development record's goal and completion criteria. State the ticket's title, or the goal, before starting. If the brief is ambiguous in a way that changes what you build, ask whoever gave you the work (Main through `ask_main`, for a collaborator).

Reproduce bugs first. Load `diagnosing-bugs` for unclear failures and `tdd` for behavior that needs new tests.

Check affected behavior and run required acceptance commands. Main can run local reproducible Quick checks once through `request_merge` with `selfCheck: true` and `mergeChecks`. Keep the commands, exit codes and output. Broaden checks for shared models, migrations, permissions, dependency locks or build configuration. Repeat a check if its inputs changed, it failed or there is an unresolved question.

Review the final diff against the criteria and project rules. Use `code-review` for complex or risky changes. Fix blockers within scope. An independent Reviewer may still be required.

For formal delivery commit your changes on the assigned branch unless the user excluded commits. Stay inside the brief's scope.
