# Formicand contributor entry point

[中文](AGENTS.md) | English

This guide is for contributors and coding agents. [AGENTS.md](AGENTS.md) is the authoritative Chinese version. For installation, see the [product page](README.md). For usage, see the [user guide](docs/en/guide.md). The product's own agent prompts and skills live in `.pi/`.

## Start a change

Use Node.js 22.19.0 or later and install dependencies with `npm ci`.

1. Find the responsible module in the [repository map](#repository-map). Use the [code map](docs/development.md#代码地图) to trace its implementation, callers and tests.
2. Read the local `AGENTS.md` in each affected directory. Directory guides and process records are in Chinese. Each directory guide is authoritative for its module. Check the [pitfall index](docs/pitfalls/README.md) for relevant tools, paths and interfaces, and check whether the change needs [independent review](#independent-review).
3. Check the code, tests and [architecture](docs/development.md#架构) to establish current behavior and acceptance criteria. Reproduce the issue, then follow the [implementation rules](#implementation-rules). Check the [Pi dependency boundary](#pi-dependency-boundary) and [interface design](#interface-design) when applicable.
4. Follow [verification and delivery](#verification-and-delivery) to update documentation, run checks, report results and clean up after the merge.

For cross-platform changes, use the [cross-platform workflow](docs/development.md#跨平台改动的分工与交接) to identify shared code, target-machine checks and the handoff commit.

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

## Implementation rules

### Module responsibilities

- Extend the responsible service or controller. For Pi tools, work in `.pi/runtime/tools/`. Keep `web/app.js`, Coordinator and the Pi extension entrypoint focused on wiring components together.
- The desktop renderer uses the local backend over HTTP/SSE. Shared business modules must not import CLI entrypoints. The runtime must not import Dashboard. ESLint enforces these boundaries.
- Routes validate inputs, call services and map responses. Run/ProcessHost manage processes. Importing a service must not bind ports, install signal handlers or issue model requests.

### Types, errors and compatibility

- Use strict TypeScript and ESM. Keep `.js` suffixes on local TypeScript imports and `.cjs` for the desktop host. Validate external JSON, files, tool arguments and HTTP/IPC inputs at the boundary. Identify the cause of errors without exposing secrets.
- Handle or propagate errors. Only treat expected errors, such as a missing file, as missing or damaged data. Rethrow the rest. Background tasks must log errors when no caller can receive them.
- Avoid redundant checks and assertions when the type already guarantees a value. ESLint checks discarded errors and unnecessary conditions and assertions. Keep `eslint-suppressions.json` empty. Justify individual exceptions with `// eslint-disable-next-line <rule> -- <reason>`. See the [lint rules](docs/development.md#lint-规则) for build prerequisites and scope.
- Check both producers and consumers when changing stored formats, events, HTTP or IPC. Preserve existing field meanings and document migration and recovery for breaking changes.

### Files and data

- Keep public entrypoints, licenses, sample configuration and tool settings at the root. Maintain technical documentation in `docs/` and build and launch scripts in `scripts/`. Do not commit generated output or machine-specific configuration.
- Format only your changes. Avoid unrelated reformatting, dependency upgrades and module moves. Do not fix product issues by editing Pi in `node_modules` or generated files. Record the source, version and differences for third-party changes.
- Keep `config.json`, `.formicand/`, `.tmp/`, `applications/`, `workspace/`, `task-*/`, supervisor locks and user data out of source control and release packages. Do not read real secrets, delete runtime data or clean up user tasks. Use isolated temporary directories and local fake model servers for tests.

## Pi dependency boundary

Only modules that own the Pi process may import `@earendil-works/pi-*` at runtime. Other modules must use `import type`. The [ESLint rule](eslint.config.mjs) `formicand/pi-import-boundary` defines the allowed paths. The [boundary tests](test/architecture-boundaries.test.js) check both language versions of this list.

- **Extensions and launchers** live in `.pi/` and `scripts/`.
- **Model configuration** includes `src/kit/model/connection-test.ts`, `src/kit/model/model-cache.ts`, `src/kit/model/model-levels.ts`, `src/kit/model/model-profile.ts`, `src/kit/model/model-provider.ts`, `src/runtime/main-request-retry.ts`, `src/runtime/model-request-recording.ts` and `src/runtime/role-completion.ts`. Only these modules may import internal Pi subpaths such as `@earendil-works/pi-ai/api/...`.
- **Maestro session files** are handled by `src/runtime/conversation-fork.ts` and `src/runtime/main-message-edit.ts`. While Maestro is stopped, the backend can rewrite sessions for editing and resending, forks and offline context handoffs.
- **Both applications' Pi extensions** share `src/kit/session/context-windows.ts` and `src/kit/shell-tools.ts` for context handoffs, clearing old tool results, archiving large results and selecting shell tools for the host.

## Interface design

### Layout and actions

- Use visual hierarchy, spacing and a clear primary action. First-time users should know where to click and what will happen.
- Omit slogans, tutorials and redundant labels or instructions. When revising a screen, remove redundant text first, then refine layout and button wording. Prefer an info icon with a tooltip for necessary details.
- Keep form labels and accessible names for screen readers. Explain the consequences of dangerous or irreversible actions such as deletion, payment or permanent submission.
- Preserve smooth animation and responsive icons and lists while refining the visuals. See the [frontend guide](web/AGENTS.md#性能与动效).

### General-purpose icons

Use only [Formicand’s hand-drawn set](design/exports/formicand-icons/index.html) for general-purpose UI icons.

1. If an icon is missing, use the closest match in meaning from the same set. Do not draw a one-off substitute or use a third-party icon.
2. Record the intended meaning, location and substitute icon name under `待补图标` in the requirement ledger’s development record. If there is no linked record, put the same tag and details in a comment at the point of use.
3. Once the icon is available, replace the substitute and update the record or remove the comment.

## Independent review

Changes touching any path below require an independent Reviewer. Maestro's own checks alone cannot authorize a merge. The program reads the rules in effect when development began. Each row names a file or directory. A `*` matches within a single path segment.

| Path                                   | Reason                                     |
| -------------------------------------- | ------------------------------------------ |
| `src/storage`                          | persistent formats and migrations          |
| `src/workspace/*-repository.ts`        | project data reads and writes              |
| `src/dashboard/*-routes.ts`            | HTTP interfaces                            |
| `desktop`                              | desktop host, IPC and backend lifecycle    |
| `src/security`                         | execution permissions and host credentials |
| `src/kit/computer/window-blocklist.ts` | the window blocklist                       |

## Verification and delivery

### Update the documentation

Whenever you finish a feature, update and organize its documentation in the same change. Follow the [documentation conventions](docs/development.md#文档约定).

- Check the final implementation, fill gaps in instructions and examples, remove obsolete content and fix broken links. Consolidate duplicate explanations and link to the shared text. Update the [document registry](AGENTS.md#文档) when adding, moving or deleting documents.
- When user workflows change, update both editions of the [user guide](docs/en/guide.md) and the [formicand-docs](.pi/skills/formicand-docs/SKILL.md) skill. Keep the [code map](docs/development.md#代码地图) in sync with changes to features, commands, configuration, paths and interfaces.
- Keep remaining work and next steps in the requirement ledger’s development records, outside the repository documentation.

### Choose checks by scope

| Scope                               | Commands                                               | Coverage                                                                                     |
| ----------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Documentation only                  | `npm run check:docs` and `npm run format:check`        | Links, heading anchors and formatting                                                        |
| Behavior changes                    | Run the relevant behavior tests, then `npm run verify` | Runtime and web asset builds, source hygiene, static checks and the release-runner self-test |
| Broad changes or release acceptance | `npm run verify:full`                                  | Full build, release-runner self-test and all deterministic Node tests                        |

Use a command such as `npm run test:unit -- --match model` to select test files by name. Use `npm run check:source` to detect private configuration, credentials, personal paths and generated or retired documents. See [local testing](docs/testing.md) for the full command list and test layers.

Exercise real lifecycles where relevant. Mock assertions alone are insufficient. Record browser, native, real-model and clean-install results separately.

### Commit and merge

- In the commit message, describe the problem, result, affected modules and interfaces, commands run, failures, skips and anything left unverified.
- **Clean up after merging.** Once the task is complete, accepted and merged into `main`, automatically remove the worktree created for that task, then delete its local branch. No further confirmation is needed. If the worktree has uncommitted changes or the branch has commits missing from `main`, keep both and explain why.

### CI and releases

- **Routine checks.** Pull requests and pushes to `main` run desktop policy unit tests and `npm run check:ci`. Desktop changes also trigger smoke tests of unpacked builds on three platforms. These tests can run on a schedule or manually. Run full regressions locally when the scope warrants them.
- **Before drafting a release.** Review every commit since the last public release and commit updates to the bundled `formicand-docs` skill. Maestro uses it to answer users’ questions. Match the entries in `references/` to the final features, entry points, buttons, commands and settings. Remove retired content and update the description and lookup table in `SKILL.md` for new topics.
- **No tags for drafts.** Do not create or push a version tag such as `v0.2.0` while preparing, rebuilding or checking a draft. The draft records its commit, and GitHub creates the tag when the approved release is published. Automatic updates on Windows and Linux read GitHub’s release feed, which also lists tags without a published release. When such a tag comes first, checking for updates fails.
- **Release acceptance.** Record separate evidence for third-party notices, distribution channels, signing and notarization, clean-machine installation, actual model connections and release approval. Never report incomplete checks as passing.
- **Version requirements.** Stable releases from 1.0.0 must pass the applicable P0 checks. For limited public betas before 1.0, follow the [contributing guide](CONTRIBUTING.en.md) to state the supported scope, disclose self-signing and lack of notarization, and list outstanding checks.

Formicand’s own code uses MIT. See [third-party notices](THIRD_PARTY_NOTICES.md) for exceptions and [packaging and releases](docs/development.md#打包和发布) for the full procedure.
