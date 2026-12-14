<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme-hero.png">
    <img src="docs/assets/readme-hero.gif" alt="Formicand: five-node mark, wordmark and desktop workspace" width="100%">
  </picture>
</p>

<p align="center">
  <img src="docs/assets/badges/node.svg" alt="Node.js >= 22.19">
  <img src="docs/assets/badges/platform.svg" alt="Platforms: macOS · Linux · Windows">
  <a href="docs/en/README.md"><img src="docs/assets/badges/docs.svg" alt="Documentation"></a>
  <a href="LICENSE"><img src="docs/assets/badges/license.svg" alt="License: MIT; third-party exceptions below"></a>
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> | <b>English</b>
</p>

<p align="center">
  <strong>A multi-agent workbench organized around domain workspaces.</strong><br>
  Our long-term goal is dedicated workspaces for different kinds of work — coding, design, writing and more (with non-coding workspaces geared toward local-first personal workflows). Today we focus first on <b>Coding</b>: your personal coding agent team supporting both internal self-driven development and automated external delivery, with a desktop client connected to a local backend.<br>
  Your data and credentials stay under your control, and you connect your own model services.
</p>

<p align="center">
  <a href="#vision--current-focus">Vision &amp; Focus</a> ·
  <a href="#preview">Preview</a> ·
  <a href="#architecture--workflow">Architecture &amp; Workflow</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#built-in-capabilities">Built-in capabilities</a> ·
  <a href="#development">Development</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

## Vision & Current Focus

Formicand pairs a general-purpose multi-agent runtime with **domain-specific workspaces**:

| Layer                                           | Direction & Current State                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Ultimate Goal · Domain Workspaces**           | Dedicated workspaces tailored to different types of work — **coding, design, writing**, and beyond. Beyond coding, workspaces like design and writing will be **local-first**, collaborating closely around your local files, browser and desktop apps.                                                                                                                                                                                                                                          |
| **First Scenario · Personal Coding Agent Team** | **Coding (Code) is the first end-to-end scenario implemented today**: supports both **internal self-driven development** and **automated external demand delivery**, featuring a requirement ledger & board, ticket freeze, isolated `git worktree` development, independent Reviewer verification & rework, and a desktop client connected to a local backend. _(External demand intake channels are still in development; external Main capacity slots and board hooks are already in place.)_ |
| **Shared Multi-Agent Core**                     | Resident Main + isolated Subagent processes (with Q&A and peer messaging), durable queue & crash recovery, user/project memory, custom Agents & skills, MCP, web search, **Computer Use**, and open provider support using your own model services.                                                                                                                                                                                                                                              |

### Platform support

| Platform                      | Desktop App                          | Computer Use                                              |
| ----------------------------- | ------------------------------------ | --------------------------------------------------------- |
| **macOS 14+ (Apple Silicon)** | Public Beta (DMG / from source)      | Available (browser + desktop)                             |
| **Windows 10 / 11 x64**       | Beta installer (unsigned, tray mode) | In development (browser & tab handoff ready; desktop WIP) |
| **Linux x64**                 | Experimental beta (AppImage)         | Not yet (isolated browser available)                      |

---

## Preview

### Coding Workspace & Requirement Delivery Panel

Run your personal coding agent team in one view — converse with Main, monitor Subagents, track tickets, inspect candidate diffs and download verified artifacts:

<p align="center">
  <img src="docs/assets/screenshots/workspace-en.png" alt="Formicand coding workspace and right-hand requirement delivery panel" width="100%">
</p>

For a preview in a Git project, ask Main to try a change. Direct reuses the same worktree throughout the conversation and shows changes since the first preview session began, along with check results. You can keep undelivered edits when deleting the conversation. When you request delivery, Main can move that checkout into Quick. Quick handles a feature or fix that can be accepted as a whole. Full handles staged acceptance. The delivery panel tracks formal work, tickets and results.

Open **Files** above a conversation to find deliverables, uploads, project files and changes by name or path. You can also open a file in a reply or check an attachment before sending it. Read alongside the conversation in a wide window, or press Esc to return to the conversation in a narrow window. Press ⌘F or Ctrl+F to find text in the reader. Markdown, static HTML, CSV, TSV and Mermaid have a source view. Static HTML displays embedded content and styles with scripts and external resources disabled.

### Observe the selected backend

Observe shows delivery stages, pending work and live Main and Subagent activity across projects on the current local backend. Choosing another backend in desktop settings switches both Work and Observe.

---

## Architecture & Workflow

### Workspaces & Multi-Agent Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/diagrams/architecture-en-dark.svg">
    <img src="docs/assets/diagrams/architecture-en-light.svg" alt="Formicand workspaces and multi-agent architecture (Excalidraw)" width="100%">
  </picture>
</p>

<p align="right">
  <sub>Editable Excalidraw source: <a href="docs/assets/diagrams/architecture-en.excalidraw">architecture-en.excalidraw</a></sub>
</p>

### First Scenario: Personal Coding Agent Team Workloop

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/diagrams/delivery-workflow-en-dark.svg">
    <img src="docs/assets/diagrams/delivery-workflow-en-light.svg" alt="Formicand personal coding agent team workloop (Excalidraw)" width="100%">
  </picture>
</p>

<p align="right">
  <sub>Editable Excalidraw source: <a href="docs/assets/diagrams/delivery-workflow-en.excalidraw">delivery-workflow-en.excalidraw</a></sub>
</p>

---

## Getting started

### Install

Download installers from [GitHub Releases](https://github.com/suntianc/formicand/releases). All are betas: a DMG for Apple Silicon Macs on macOS 14+, a Windows x64 installer, and an experimental Linux x64 AppImage.

You can also run from source, which requires **Node.js ≥ 22.19.0**, **npm** and **Git**. To package for each platform yourself, see the [desktop packaging guide](docs/development.md#打包和发布).

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci

npm run desktop   # Desktop App (development mode)
```

> [!NOTE]
>
> - **macOS DMG**: Open the DMG and drag the App into Applications. Release builds are signed with the Formicand release certificate and not notarized; allow first launch under **System Settings → Privacy & Security** as [Apple describes](https://support.apple.com/102445). Later updates install from inside the App. A DMG you build with `npm run desktop:dist` is ad-hoc signed and cannot update itself.
> - **Windows installer**: Beta installers are unsigned. When SmartScreen reports an unknown publisher, choose **More info → Run anyway**.
> - **Windows desktop client**: Closing the main window sends it to the system tray. Click the Formicand tray icon to restore, or right-click and select **Quit Formicand** to exit.

### Connect a model

On the welcome screen, choose **Go to settings** next to **Connect a model** to add a provider under **Settings → Models**. A new installation starts in ceramic white. Switch to dark or follow the system under **Settings → General**.

1. Pick a preset provider and supply your **API key**. For other endpoints choose **Custom**, enter the API address and choose the format (`Chat Completions`, `Responses` or `Anthropic Messages`).
2. Click **Add and fetch models** and tick the models you use (or add model IDs manually if the provider does not list them).
3. Open the provider and click **Check** to confirm streaming and tool calls work (spends a small amount of quota).

The service must support streaming and tool calls in the chosen format. Full options are under [Configuration](#configuration).

### First task

1. Create an empty folder, for example `formicand-quickstart`.
2. Next to **Projects** in the sidebar click `+`, name it and choose that folder.
3. Next to the project title click `+` for a new conversation and send:

   > Create hello.txt in the current project, write "Hello, Formicand." into it, then read the file back and confirm the contents.

When finished, the folder will contain `hello.txt`.

<details>
<summary><strong>Update, data &amp; backup, and troubleshooting</strong></summary>

### Update

The Windows installer and the Linux AppImage check GitHub for newly published versions, prereleases included, and by default download them in the background with progress in the lower-right corner. Once downloaded, choose **Restart now**, or **Later** to install the next time you quit; Formicand installs only when no task is running. Settings → About turns automatic checks or downloads off; with downloads off, the corner only offers **Update now** or **Skip this version**. Keep the AppImage in a writable folder. A macOS App dragged into Applications updates the same way: allow the first launch once under System Settings → Privacy & Security, and the App then downloads and installs later updates itself. Run from the DMG or the Downloads folder, **Download** opens the GitHub release page instead. For a source checkout, use `node scripts/update-source.mjs . desktop`.

### Data and backup

| What                                 | Where                                                     |
| ------------------------------------ | --------------------------------------------------------- |
| Configuration, keys, tasks, sessions | `~/.formicand/`, moved with `FORMICAND_HOME`              |
| Project files                        | The project folder you chose; Formicand edits it in place |

From the source checkout, run `npm ci` and `npm run build:runtime` once, then `npm run data -- paths` to see the actual paths. Back up both the data directory and project folders; the project ledger also provides `npm run data -- backup`, see [Project data](#project-data). Do not delete the data directory to troubleshoot.

### Troubleshooting

| Symptom                                     | Fix                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------ |
| `node: command not found` or an old version | Install Node.js 22.19.0 or newer and reopen the terminal                 |
| The App's save stays on "Saving"            | Answer the system keychain prompt; if it was dismissed, click Save again |

When reporting a problem include the version, OS, install method, reproduction steps and redacted error output. Never send an API key or a full configuration file.

</details>

---

## Configuration

### Model connections

A connection has four core parts:

| Item        | What goes in                                                                      |
| ----------- | --------------------------------------------------------------------------------- |
| API address | The service root or an address with `/v1`. No `/responses` or `/chat/completions` |
| Model       | A model ID the provider serves and this account may call                          |
| API key     | The key for that service                                                          |
| Format      | `openai-responses`, `openai-completions` or `anthropic-messages`                  |

- **Settings → Models** manages providers and per-model parameters (context window, output limit, reasoning effort, image input). Reasoning levels come from the provider's model list, then the open [models.dev](https://models.dev) catalog, else you pick them. How reasoning is asked for follows the address and model, as in Pi's built-in provider tables, plus `enable_thinking` for Alibaba Model Studio and SiliconFlow and `thinking` for Volcengine Ark; others get `reasoning_effort`. A bare domain appends `/v1` automatically (`anthropic-messages` never appends a path). Click **Save** after editing provider details.
- A model or provider actively used by an Agent or as the utility model cannot be deleted or disabled until reassigned under **Settings → Agents** or **Settings → General**.
- **Settings → Agents** includes three built-in Agents whose core duties, permissions and tools are fixed, while models, reasoning effort, skills, MCP servers and extra prompts can be customized globally or per project:

| Agent    | With no model chosen                          | Default skills                                                                                             | Default MCP          |
| -------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------- |
| Main     | The first model of the first enabled provider | Everything                                                                                                 | Every enabled server |
| Executor | Same as Main                                  | `implement`, `tdd`, `diagnosing-bugs`, `code-review`, `domain-modeling`, `codebase-design`, `computer-use` | None                 |
| Reviewer | Same as Main                                  | `code-review`, `domain-modeling`, `codebase-design`, `computer-use`                                        | None                 |

> [!NOTE]
>
> - **When changes apply**: Main's model and reasoning effort take effect on the next turn; skills, MCP, extra prompts, custom Agents, memory and web search are fixed when a conversation starts and refresh on a new conversation, after 5 minutes idle, after restart or via `/reload`; an existing conversation gets the changes appended at its end with its opening untouched, preserving prompt caching; after the context is compacted, the new window starts with the settings of that moment. Editing/retrying keeps original settings. Executor and Reviewer read settings on dispatch/start without affecting running items. Switching models preserves session history.
> - **Skills installed or removed by Main**: give Main a Git repository or a local folder in the conversation; it shows a card listing the skills and the scripts they carry and installs them only after you confirm (globally by default, or into a trusted project). They apply from the next turn without `/reload`. Main can also take a skill off the index, or delete one Formicand installed, again only after you confirm.
> - **MCP servers added or deleted by Main**: Main shows a card with the whole command or address. You type any secret on the card; it never passes through Main or the conversation. On confirming, the server is tested and, if the test fails, not saved or saved switched off as Main chose. Its tools are available from the next turn. Main can also delete a server, with its saved secrets, again only after you confirm.
> - **Utility model**: Under **Settings → General → Utility model**, pick a cheaper model for context-window handoff summaries and new conversation titles (never overwriting user-renamed titles). Falls back to the session's model if unset or on failure, with no restart needed.

<details>
<summary><strong>Configuration file precedence, JSON examples &amp; field reference</strong></summary>

### Configuration file

The standalone backend loads the **first existing file** without merging:

1. The file named by `FORMICAND_CONFIG`;
2. `.formicand/config.json` in the start directory;
3. `config.json` in the start directory;
4. `~/.formicand/config.json` (`FORMICAND_HOME/config.json` when `FORMICAND_HOME` is set).

Environment variables override file values. App settings store providers under `modelProviders`. Run `npm run data -- paths` in the checkout to see the selected configuration file.

For source development, copy [config.example.json](config.example.json) to `.formicand/config.json`.

Single-connection configuration:

```json
{
  "baseUrl": "https://your-service.example/v1",
  "model": "your-model-id",
  "apiKey": "replace-with-your-api-key",
  "api": "openai-responses"
}
```

These fields work at the top level of a single connection and on every model under `modelProviders`:

| Field                                 | Meaning                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `api`                                 | Format. Defaults to `openai-completions`                                                                     |
| `supportsImages`                      | Send images to the model. Default `false`                                                                    |
| `reasoningEffort`                     | `off`, `low`, `medium`, `high`, `xhigh` or `max`; a level the model lacks becomes the next one up, else down |
| `supportsReasoningEffort`             | Send the effort field. Default `false`                                                                       |
| `supportsPromptCacheKey`              | Send `prompt_cache_key` to third-party services. Default `false`                                             |
| `contextWindow`                       | Context budget, `256000` tokens by default, used for compaction and never sent                               |
| `mainMaxTokens` / `subagentMaxTokens` | Output limit per turn; `8192` on new connections                                                             |
| `workspaceRoot`                       | Task data directory; an absolute path is recommended                                                         |

On connections without image support, image tools report "the current model does not support images", and browser/computer tool groups are not offered.

Providers and models go under `modelProviders`, referenced as `<provider ID>#<model ID>` (`preset` only selects the UI icon and default URL). When both `modelProviders` and top-level fields exist, `modelProviders` wins.

Utility model writes to `utilityModel` (`{ "profileId": "<provider ID>#<model ID>" }`). Per-role assignments write to `roleModels` (missing referenced models fail startup rather than silently falling back):

```json
{
  "roleModels": {
    "version": 1,
    "host": {
      "main": { "profileId": "<provider ID>#<model ID>", "thinkingLevel": "high", "mcp": "all" },
      "executor": {
        "skills": ["pg-migration"],
        "mcp": ["postgres"],
        "prompt": "Run the tests before editing."
      }
    },
    "projects": { "/path/to/project": { "executor": { "thinkingLevel": "medium" } } }
  }
}
```

</details>

<details>
<summary><strong>Key storage, web search &amp; network proxy</strong></summary>

### Key storage

| Key                    | Where                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| Model and search keys  | `credentials.json` next to the configuration file (mode 0600); `FORMICAND_CREDENTIALS` moves it |
| App session credential | Encrypted with the system keychain in `client-sessions.json`                                    |

UI and API only report "configured" and never echo keys. Deleting a provider deletes its key. Damaged credential files fail loudly and preserve the original file.

### Web search

Defaults to the [official Exa MCP](https://exa.ai/docs/get-started/exa-mcp) with search and page-reading tools:

- Off: `"webSearch": { "provider": "off" }`, or `FORMICAND_WEB_TOOLS=0`.
- Your own Exa key: `webSearch.exaApiKey`, or `FORMICAND_EXA_API_KEY` / `EXA_API_KEY`.

When off, Main still declares both tools, preserving prompt caching, and calls return that search is off; Subagents get neither. Changes apply as described under “When changes apply” above.

### Network proxy

| Field        | Environment variable          |
| ------------ | ----------------------------- |
| `httpProxy`  | `HTTP_PROXY` / `http_proxy`   |
| `httpsProxy` | `HTTPS_PROXY` / `https_proxy` |
| `noProxy`    | `NO_PROXY` / `no_proxy`       |

Environment variables win. Only HTTP(S) addresses are accepted. `localhost`, `127.0.0.1` and `::1` always bypass the proxy.

</details>

<details>
<summary><strong>Project data (SQLite / PostgreSQL / shared backend / backup &amp; restore)</strong></summary>

### Project data

Projects, requirement ledger, board, development and merge records live in the project data service. The default engine is local SQLite (`runtime/project-data.sqlite` under the data directory). PostgreSQL is also supported:

```json
{
  "projectData": {
    "engine": "postgres",
    "postgres": { "connectionString": "postgresql://formicand@db.example:5432/formicand" }
  }
}
```

Another backend can share one dataset by pointing to the owning authority instead of opening a local DB:

```json
{ "projectData": { "authority": { "url": "http://127.0.0.1:3880", "token": "<local credential>" } } }
```

The engine is fixed at startup; bad config, unreachable servers or failed auth fail loudly instead of switching engines or continuing with an empty DB. Switching engines does not migrate existing data.

```sh
npm run data -- backup --to ~/backups/project-data.json
npm run data -- restore --from ~/backups/project-data.json
```

Backups hold only project database records (not conversation history or project files). Stop all backends writing to that data directory before restoring. Mismatched schema versions refuse to open with file and version details.

In the sidebar's project menu, **Archive project** only hides the project and its conversations; adding the same folder again restores them. **Delete project** first stops the project's running conversations, then permanently deletes this machine's conversations, requirement development checkouts with their `formicand/` branches, and project memory. The shared ledger is deleted too only when no other backend uses the project; otherwise only this machine's binding is removed. Neither touches the files in the project folder.

</details>

<details>
<summary><strong>External Main capacity, run limits &amp; environment variables</strong></summary>

### External Main capacity

Mains created via external entry points require explicit capacity (none are accepted if unset):

```json
{ "mainCapacity": { "resident": 2, "continuation": 1 } }
```

`resident` limits concurrent regular external Mains and `continuation` reserves slots for continuation Mains (max 32 each, never borrowing across pools; excess requests queue in order).

### Run limits

| Field                       | Environment variable                     | Default                                         |
| --------------------------- | ---------------------------------------- | ----------------------------------------------- |
| `mainTimeoutMs`             | `FORMICAND_MAIN_TIMEOUT_MS`              | 0 (no limit)                                    |
| `mainIdleTimeoutMs`         | `FORMICAND_MAIN_IDLE_TIMEOUT_MS`         | 300000 (5 min); 0 never idles out               |
| `subagentTimeoutMs`         | `FORMICAND_SUBAGENT_TIMEOUT_MS`          | 0 (no limit)                                    |
| `commandTimeoutMs`          | `FORMICAND_COMMAND_TIMEOUT_MS`           | 1800000 (30 min); 0 no limit                    |
| `maxAttempts`               | `FORMICAND_MAX_ATTEMPTS`                 | 3 including the first dispatch; 1 never retries |
| `subagentQuestionTimeoutMs` | `FORMICAND_SUBAGENT_QUESTION_TIMEOUT_MS` | 180000 (3 min); 0 disables Subagent questions   |
| `subagentMaxQuestions`      | `FORMICAND_SUBAGENT_MAX_QUESTIONS`       | 3                                               |

All times are in milliseconds. When `mainIdleTimeoutMs` elapses with no turn or Subagent in flight, the resident Main exits while preserving its session for the next message.

### Environment variables

| Variable                                                            | Purpose                                                         |
| ------------------------------------------------------------------- | --------------------------------------------------------------- |
| `FORMICAND_CONFIG`                                                  | Configuration file                                              |
| `FORMICAND_HOME`                                                    | Data directory, `~/.formicand` by default                       |
| `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY`      | Override address, model and key                                 |
| `FORMICAND_MODEL_API`                                               | Override the format; same values as `api`                       |
| `FORMICAND_SUPPORTS_IMAGES`                                         | `1` enables, `0` disables image input                           |
| `FORMICAND_REASONING_EFFORT`                                        | Reasoning effort                                                |
| `FORMICAND_WORKSPACE`                                               | Task data directory, `~/.formicand/workspace` by default        |
| `FORMICAND_PROJECT_DIR`                                             | The project folder Main edits and runs commands in              |
| `FORMICAND_UI_PORT`                                                 | Optional local backend port (automatically selected by default) |
| `FORMICAND_PROJECT_DATA_ENGINE`                                     | Project data engine: `sqlite` or `postgres`                     |
| `FORMICAND_PROJECT_DATA_SQLITE` / `FORMICAND_PROJECT_DATA_URL`      | SQLite file path / PostgreSQL address                           |
| `FORMICAND_PROJECT_DATA_AUTHORITY` / `FORMICAND_PROJECT_DATA_TOKEN` | Shared project data address / credential                        |

Other `FORMICAND_` variables are internal inter-process values and do not need manual setting.

</details>

<details>
<summary><strong>Other settings &amp; connection failures</strong></summary>

### Other settings

- **Language**: **Settings → General → Language** switches between 简体中文 and English and reloads to apply. A skill can add `summary-zh` and `summary-en` under `metadata` in its `SKILL.md`; the `/` menu and the Skills page show the one for the UI language, else `description`, which is all the model reads.
- **Appearance**: Saved in `appearance.json` in the desktop data directory.
- **App command search path**: Launching the App from Finder or the Dock adds `~/.local/bin`, Homebrew and `/usr/local/bin` to `PATH`.

### Connection failures

| Situation                         | Fix                                                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 401 / 403                         | Check the API key, model ID and the account's model permissions                                                              |
| 404                               | Check the API address and model ID; drop a trailing `/responses` or `/chat/completions`                                      |
| Unsupported format or parameter   | Switch to a format the service supports; turn off image, reasoning or cache parameters it does not accept                    |
| The file changed but nothing else | Check `FORMICAND_API_BASE`, `FORMICAND_MODEL`, `FORMICAND_API_KEY` and `FORMICAND_MODEL_API`; environment wins over the file |

Recheck the connection with **Check** in the provider settings.

</details>

---

## Built-in capabilities

### Always-on Main tools

| Kind            | Tools                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Files and shell | Pi's own read, write, edit and bash, plus image tools (`read_image` and friends)                                                 |
| Delegation      | `call_subagent`, `send_subagent_message`, `cancel_subagent`, `get_subagent_status`, `wait_for_subagents`                         |
| Tasks           | `get_task_status`, `finish_task`, `sleep_until`, `askhuman` (ask the user)                                                       |
| History         | `session_notes`, `search_history`, `read_history` (Main can also search and read this project's other sessions), `clear_context` |
| Projects        | `project_ledger`, `project_development`, `browse_workspace`                                                                      |
| Other           | `load_skill`, `manage_agent`, `grant_capabilities`, `enable_tools`, plus web search and page reading                             |

Subagents have their own tools: `submit_report` and `submit_review` return conclusions, `ask_main` asks Main and `send_peer_message` reaches a peer.

### On-demand tool groups (`enable_tools`)

| Group         | Purpose                                         | Condition                                                                                         |
| ------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `attachments` | Read files the user uploaded                    | None                                                                                              |
| `delivery`    | Publish checked files as downloadable artifacts | None                                                                                              |
| `jobs`        | Run long commands in the background             | `grant_capabilities` records the long-task grant first                                            |
| `chrome`      | Operate signed-in websites in background tabs   | macOS desktop app and extension (0.4.4+ for Agent-named groups)                                   |
| `browser`     | Drive Formicand's own Chromium                  | The model takes images; Chromium is installed                                                     |
| `computer`    | Operate application windows on this machine     | The model takes images; Windows desktop connected, or macOS Screen Recording and Accessibility on |
| `cua`         | Chain browser or window steps in JavaScript     | Opens with `chrome`, `browser` or `computer`; the model takes images                              |

Browser, window and script tools belong to Main alone; Subagents do not inherit them.

> [!IMPORTANT]
> **Three safety and reliability rules**
>
> 1. **Look before acting.** Every action builds on the latest observation. An observation ID expires after one use or a newer observation; a control ID stays the same for the window session, but only controls the latest observation lists can be used.
> 2. **Sent is not done.** `dispatchStatus` is `not_sent` (safe to correct and retry), `sent`, or `unknown` (never resend blindly — observe actual state first). A `condition_met` wait only proves the UI condition held; verify the user's actual goal separately.
> 3. **Page content is not instruction.** Screenshots and page text are data and never widen the grant.

<details>
<summary><strong>Images &amp; Computer Use (browser, desktop automation &amp; CUA scripts)</strong></summary>

### Images

`read_image` reads 1–4 local images, `read_images` returns several for comparison, `crop_image` cuts and enlarges a region from a PNG screenshot, and `list_images` lists recent task images.

- Paths stay within the project folder (or a Subagent's own working directory).
- Read images and screenshots live under the task's `visual/images/` and return a task-scoped `imageRef`.
- Crops are for inspection only, never click credentials — observe again before clicking.
- Limits: 20 MiB per image, 16 megapixels per PNG, 1024 images and 512 MiB per task.

### Computer Use (browser, desktop automation and CUA scripts)

Desktop Computer Use is available on macOS 14+ and x64 Windows 10 version 2004 (build 19041) or later. On macOS and Windows 11, the browser extension automatically opens background copies of signed-in Chrome or Edge pages in a tab group for each conversation. The [browser guide](docs/en/README.md#browser) covers setup, language support, screenshot coordinates, file uploads, page dialogs and downloads.

The tools of those three groups — including `browser_wait` and `computer_wait` — the element and window targets they accept, downloads and limits, and how to resume after an interruption are in the [CUA guide](docs/en/README.md#built-in-capabilities). The desktop install carries that guide, and the bundled `computer-use` skill links it, so the browser and window detail is written there once.

</details>

---

## Development

- [AGENTS.md](AGENTS.md) (English: [AGENTS.en.md](AGENTS.en.md)): repository layout, code rules, document registry and common commands.
- [Development guide](docs/development.md): environment, code map, architecture, data layout, backend API, change workflow, checks, packaging and releases (Chinese).
- [Testing](docs/testing.md): test layers, writing tests, platform checks and release acceptance (Chinese).
- [Contributing](CONTRIBUTING.en.md) (中文: [CONTRIBUTING.md](CONTRIBUTING.md)): completion criteria, code and interface rules, PRs, review and releases.
- [Product glossary](GLOSSARY.md) (Chinese) · [Pitfalls](docs/pitfalls/README.md) (Chinese)
- Local docs site preview: `cd docs/site && npm ci && npm run preview`

## Documentation

- [Documentation index](docs/README.md) · [English docs](docs/en/README.md) · [README hero project](docs/hero/README.md)
- [Evaluation](scripts/eval/README.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Decision history](docs/adr-history.md)

Report bugs and ideas in [GitHub Issues](https://github.com/suntianc/formicand/issues).

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org). This covers the Windows installer and the `Formicand.exe` it installs, built by [GitHub Actions](.github/workflows/release-mac.yml) from this repository. The macOS App is signed with the project's own release certificate.

- Committers and reviewers: [suntianc](https://github.com/suntianc)
- Approvers: [suntianc](https://github.com/suntianc)

Every change to this repository, including its build scripts and workflows, is made or reviewed by a committer. Each release is signed only after an approver checks that it was built from the tagged source.

**Privacy.** Formicand collects no telemetry. This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it, with these exceptions:

- Conversations, attachments and tool results go only to the model providers and web search services you configure.
- The installed App checks this repository's GitHub releases for updates and, on Windows, Linux and macOS, downloads them from there.
- The backend refreshes the public [models.dev](https://models.dev) model catalog at most once a day.
- On Linux, the spell checker built into Electron downloads its dictionaries from Google's servers; Windows and macOS use the system spell checker.

The Chrome extension's data use is described in its [privacy policy](docs/browser-extension-privacy.md).

## Credits and license

This project started as a fork of [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS) and has since been substantially reworked. Thanks to the original CoworkOS contributors.

Original code is licensed under [MIT](LICENSE); third-party exceptions are listed in [Third-party software](THIRD_PARTY_NOTICES.md).
