# Formicand contributor entry point

[中文](AGENTS.md) | English

This guide is for contributors and coding agents. Users start with [README](README.md). Product agent prompts and skills live under `.pi/` and are separate from repository development instructions. `AGENTS.md` is the canonical instruction file; this page is its English translation.

## Start a change

1. Use the [code map](docs/development.md#代码地图) to find the implementation owner, consumers and tests before adding branches to entrypoints.
2. Read the target directory's `AGENTS.md`; read both sides when crossing directories. Consult entries matching the current tools, paths or interfaces in the [pitfall index (Chinese)](docs/pitfalls/README.md).
3. Code, tests and [architecture](docs/development.md#架构) define current behavior. Choose work from current issues and acceptance criteria.
4. Reproduce the problem, edit the owning module, run relevant behavior tests and local verification, then report commands, failures and skips actually observed.

For changes affecting multiple desktop platforms, use the [cross-platform workflow (Chinese)](docs/development.md#跨平台改动的分工与交接) to identify shared implementation, target-machine checks and the commit to hand off.

## Repository map

| Location                                        | Responsibility                                                              | Local instructions                                |
| ----------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------- |
| `src/cli/`, `src/server-edition/`               | Backend and server-edition `formicand` commands                             | [Code map](docs/development.md#代码地图)          |
| `src/dashboard/`                                | Local HTTP/SSE, composition and Run orchestration                           | [Service](src/dashboard/AGENTS.md)                |
| `src/runtime/`                                  | Task/Run, scheduling, recovery, models and Pi sessions                      | [Runtime](src/runtime/AGENTS.md)                  |
| `src/gui/`, `src/security/`                     | Native helper programs and execution permissions                            | [Window access](docs/en/README.md#native-windows) |
| `src/kit/`                                      | Capability packages shared by both applications; import no application code | [Code map](docs/development.md#代码地图)          |
| `agent/`                                        | The personal Agent application; imports only `src/kit/`                     | [Code map](docs/development.md#代码地图)          |
| `src/domain/`, `src/storage/`, `src/workspace/` | Domain types, persistence, workspaces and artifacts                         | [Data layout](docs/development.md#数据布局)       |
| `.pi/`                                          | Product Pi composition, domain tools and skills                             | [Pi](.pi/AGENTS.md)                               |
| `web/`                                          | Desktop renderer UI and controllers                                         | [Frontend](web/AGENTS.md)                         |
| `desktop/`                                      | Electron windows, trusted IPC and backend lifecycle                         | [Desktop](desktop/AGENTS.md)                      |
| `test/`, `e2e/`                                 | Node regressions and browser/native acceptance                              | [Testing](test/AGENTS.md)                         |
| `docs/`                                         | User guides, development conventions and API references                     | [Documentation](docs/AGENTS.md)                   |
| `scripts/`, `.github/`                          | Builds, verification, packaging and CI                                      | [Development](docs/development.md)                |

Directory guides and process records are in Chinese and are authoritative for their modules; the development guide holds the architecture and code map. The document registry lives in the Chinese [AGENTS.md](AGENTS.md#文档): one area is documented once, and the English product guide is the English edition of the Chinese one.

## Implementation rules

- The desktop renderer uses the local HTTP/SSE backend. Shared modules must not import CLI entrypoints; runtime must not import Dashboard. ESLint enforces these directions.
- Routes validate, call services and map responses. Run/ProcessHost own processes. Importing a service must not bind ports, install signals or issue model requests.
- Extend the owning service, controller or `.pi/runtime/tools/`. Keep entrypoints focused on composition; do not centralize new capabilities in `web/app.js`, Coordinator or the Pi extension.
- Use strict TypeScript and ESM with `.js` suffixes in local TS imports; Desktop keeps `.cjs`. Validate external JSON, files, tool arguments, HTTP and IPC at their entrypoints. Errors must be actionable and must not reveal secrets.
- Handle or propagate errors, and use type-guaranteed values directly. A catch treats only the expected error (such as a missing file) as absent or damaged and rethrows the rest; background paths with no caller to receive an error log it. ESLint checks discarded errors and unnecessary conditions/assertions; the `eslint-suppressions.json` baseline is empty and stays empty. Document justified exceptions at their site with `// eslint-disable-next-line <rule> -- <reason>`. See the [lint rules](docs/development.md#lint-规则) for build prerequisites and rule coverage.
- When changing persisted formats, events, HTTP or IPC interfaces, update producers and consumers together. Document migration and recovery for breaking changes; do not reinterpret existing fields in place.
- Do not repair products by editing Pi in `node_modules` or generated files. Record origins, versions and local changes for vendored code.
- Keep public entrypoints, licenses, example configuration and tool configuration at the root. Put maintained technical documentation in `docs/`, and build/launch scripts in `scripts/`. Do not commit generated outputs or machine-specific bindings as source.
- Format only changed files. Avoid unrelated reformatting, dependency upgrades or module moves.

## Interface design

Avoid unnecessary secondary labels, explanations, helper copy, descriptions and redundant microcopy. Let layout, visual hierarchy, spacing and clear primary actions do the explaining.

- Prefer strong visual hierarchy and self-explanatory structure over explanatory text.
- Do not add slogans, tutorial paragraphs or help descriptions beneath every section by default.
- When extra information is necessary, prefer an info icon with a tooltip over permanently visible secondary text.
- Keep necessary form labels and accessible names for screen readers; visual simplicity must not compromise accessibility.
- Dangerous or irreversible actions, including deletion, payment and permanent submissions, must retain clear consequence warnings.
- After removing explanations, first-time users must still understand where to click next and what will happen.
- When revising an interface, remove redundant labels and explanations first. If clarity decreases, improve layout and button wording.
- Performance comes first: motion, icons and lists must look equally refined while keeping the best performance. See the [frontend guide (Chinese)](web/AGENTS.md#性能与动效).

## Pi dependency boundary

A runtime import of a Pi package (`@earendil-works/pi-*`) is allowed only where the Pi process is owned; every other module uses `import type`. The allowlist is the explicit one in the [ESLint rule](eslint.config.mjs) `formicand/pi-import-boundary`, and the [boundary regression](test/architecture-boundaries.test.js) keeps this section in sync with it:

- Directories: `.pi/` (extension and tools) and `scripts/` (launchers).
- Model configuration: `src/kit/model/connection-test.ts`, `src/kit/model/model-cache.ts`, `src/kit/model/model-levels.ts`, `src/kit/model/model-profile.ts`, `src/kit/model/model-provider.ts`, `src/runtime/main-request-retry.ts`, `src/runtime/model-request-recording.ts`, `src/runtime/role-completion.ts`.
- Maestro session file writes (the backend rewrites a session while Maestro is not running, for edit-and-resend, forks and offline handoff): `src/runtime/conversation-fork.ts`, `src/runtime/main-message-edit.ts`.
- What both applications' Pi extensions share (handoff windows, clearing old tool results and archiving large ones, and picking this machine's shell tools): `src/kit/session/context-windows.ts`, `src/kit/shell-tools.ts`.

Package-internal subpaths (for example `@earendil-works/pi-ai/api/...`) belong to model configuration modules only, so a Pi upgrade only has to review the modules on this list.

## Independent review

When a change touches a path below, the program will not merge it on Maestro's own checks: it needs an independent Reviewer. One path per row (a file or a directory; `*` matches within one name), read as of the version the development started from.

| Path                                   | Reason                                     |
| -------------------------------------- | ------------------------------------------ |
| `src/storage`                          | persistent formats and migrations          |
| `src/workspace/*-repository.ts`        | project data reads and writes              |
| `src/dashboard/*-routes.ts`            | HTTP interfaces                            |
| `desktop`                              | desktop host, IPC and backend lifecycle    |
| `src/security`                         | execution permissions and host credentials |
| `src/kit/computer/window-blocklist.ts` | the window blocklist                       |

## Verification and delivery

Use Node >=22.19.0 and `npm ci`. Match validation to the change: documentation-only edits run `check:docs` and `format:check`; behavior changes run related tests and lightweight `npm run verify` (runtime and web asset builds, source hygiene, static checks and the release-runner self-test). Explicitly run `npm run verify:full` for release acceptance or changes with broad impact; it performs a complete build, release-runner self-tests and the full deterministic Node suite. Do not repeat the full suite for every small edit. `npm run test:unit -- --match model` selects test files; `npm run check:docs` checks documentation links; `npm run check:source` checks current source for private configuration, credentials, personal paths and generated/retired documents. See [local testing](docs/testing.md) for the full command inventory. Test doubles do not replace lifecycle tests; browser, native, real-model and clean-install evidence are separate.

Routine PRs and main pushes run pure desktop policy tests and `npm run check:ci`. Desktop-related paths also trigger native directory-package smoke tests on three platforms, with scheduled and manual runs available. Release tags and manual release runs prepare a draft. Record local full regression, clean-machine installation and publication approval separately. See the [release guide](docs/development.md#打包和发布).

Before releasing a new version, update the product guide skill [formicand-docs](.pi/skills/formicand-docs/SKILL.md). It ships in the packages, and Maestro answers users' how-to questions from it. Go through every commit from the last public version to the release candidate: write new or changed features, entry points, buttons, commands and settings into the matching file in `references/`, remove what no longer exists, and update the description and lookup table in `SKILL.md` when a topic is added. Cover only what users can use in this version, check it against the final code, and commit it before tagging.

Change descriptions include the problem and resulting behavior, affected modules/interfaces, checks run and unverified scope. Update the relevant guide and code map when changing commands, features, paths or interfaces. Planned scope and next steps live in the requirement ledger's development records, not in repository documents.

`config.json`, `.formicand/`, `.tmp/`, `applications/`, `workspace/`, `task-*/`, supervisor locks and user data are not source. Do not read real secrets, delete running data, clean user tasks or include them in packages. Tests use their own temporary directories and local fake model servers.

Record independent evidence for third-party notices, distribution channels, signing/notarization, clean-machine installation and real model connections. Formal/stable releases (from 1.0.0) satisfy the corresponding P0 gates. A limited public beta (every version before 1.0) follows the contributing policy and declares its support, self-signed/non-notarized installation and pending acceptance; incomplete checks must not be reported as passing. Original Formicand code uses MIT; see [third-party notices](THIRD_PARTY_NOTICES.md) for exceptions. Follow [contributing](CONTRIBUTING.en.md) and the [Mac release guide](docs/development.md).
