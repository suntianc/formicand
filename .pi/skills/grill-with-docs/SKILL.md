---
name: grill-with-docs
description: Interview the user to sharpen a requirement, plan or design, and record the project's terms and decisions (GLOSSARY.md, ADRs) as they settle. Use before designing a requirement in a project whose goal, scope or acceptance still has open questions.
metadata:
  summary-zh: 逐轮提问理清需求，并记下术语和决定
  summary-en: Question a requirement into shape and record terms and decisions
---

<!-- Adapted from mattpocock/skills (MIT), skills/engineering/grill-with-docs at abeeaf9. Changes: skills load with load_skill; the skill is offered to the model. -->

Load `grilling` and `domain-modeling` with `load_skill`, and follow both: run the interview from `grilling`, and write the glossary and ADRs from `domain-modeling` as terms and decisions settle.
