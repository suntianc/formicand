<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme-hero.png">
    <img src="docs/assets/readme-hero.gif" alt="Formicand: five-node mark, wordmark and desktop workspace" width="100%">
  </picture>
</p>

<p align="center">
  <img src="docs/assets/badges/node.svg" alt="Node.js >= 22.19">
  <img src="docs/assets/badges/platform.svg" alt="Platforms: macOS · Linux · Windows">
  <a href="https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif"><img src="docs/assets/badges/chrome-web-store.svg" alt="Chrome Web Store: Formicand browser extension"></a>
  <a href="docs/en/README.md"><img src="docs/assets/badges/docs.svg" alt="Documentation"></a>
  <a href="LICENSE"><img src="docs/assets/badges/license.svg" alt="License: MIT; third-party exceptions below"></a>
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> | <b>English</b>
</p>

<p align="center">
  <strong>A local-first multi-agent workbench organized around domain workspaces — now with Formicand Queen, your resident personal Agent.</strong><br>
  Formicand pairs a <b>Coding Workspace</b> (your personal coding agent team for self-driven development and ticketed delivery) with <b>Queen</b>, a resident personal Agent you can reach over end-to-end encrypted links for research, interactive UI views, desktop automation and daily tasks.<br>
  Your data and credentials stay under your control, and you connect your own model services.
</p>

<p align="center">
  <a href="#vision--current-focus">Vision &amp; Focus</a> ·
  <a href="#preview">Preview</a> ·
  <a href="#formicand-queen">Formicand Queen</a> ·
  <a href="#architecture--workflow">Architecture &amp; Workflow</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#built-in-capabilities">Built-in capabilities</a> ·
  <a href="#development">Development</a> ·
  <a href="#documentation">Documentation</a>
</p>

---

## Vision & Current Focus

Formicand pairs a general-purpose multi-agent runtime with **domain-specific workspaces** and a **resident personal Agent**:

| Layer                                           | Direction & Current State                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **First Scenario · Personal Coding Agent Team** | **Coding (Code) is the first end-to-end scenario implemented today**: supports both **internal self-driven development** and **automated external demand delivery**, featuring a requirement ledger & board, ticket freeze, isolated `git worktree` development, independent Reviewer verification & rework, and a desktop client connected to a local backend. _(External demand intake channels are still in development; external Main capacity slots and board hooks are already in place.)_ |
| **Resident Personal Agent · Formicand Queen**   | **Available now**: a standalone resident personal Agent (`Formicand Queen.app` bundled in the macOS DMG, optional component in the Windows installer, rootless `systemd` installer on Linux). One-click local join on the same machine, or cross-device pairing over **Noise end-to-end encryption** and **Tailscale**, with continuous memory, streaming interactive UI views, web source chips, approval cards for skills/MCP and desktop control.                                             |
| **Ultimate Goal · Domain Workspaces**           | Dedicated workspaces tailored to different types of work — **coding, design, writing**, and beyond. Beyond coding, workspaces like design and writing will be **local-first**, collaborating closely around your local files, browser and desktop apps.                                                                                                                                                                                                                                          |
| **Shared Multi-Agent Core**                     | Resident Main + isolated Subagent processes (with Q&A and peer messaging), durable queue & crash recovery, user/project memory, custom Agents & skills, MCP, web search, **inline Word/Excel preview**, **Computer Use**, and open provider support using your own model services.                                                                                                                                                                                                               |

### Platform support

| Platform                      | Desktop App                          | Formicand Queen (Personal Agent)                 | Computer Use                                                             |
| ----------------------------- | ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------ |
| **macOS 14+ (Apple Silicon)** | Public Beta (DMG / from source)      | `Formicand Queen.app` in DMG (menu bar resident) | Available (browser + desktop)                                            |
| **Windows 10 / 11 x64**       | Beta installer (unsigned, tray mode) | Optional in Windows setup (system tray resident) | Browser & tab handoff ready; native window control available (iterating) |
| **Linux x64**                 | Experimental beta (AppImage)         | Rootless install script (`systemd` user service) | Isolated browser; Queen supports local `computer-use-linux`              |

---

## Preview

### Formicand Queen · Resident Personal Agent (Interactive Views & Sources)

Open **Queen** right from the top of the workspace sidebar: replies stream live **interactive UI cards** (sliders, metrics, Vega-Lite charts, tables and quick-send actions), automatically collect read web pages into **source chips**, and support chunked file uploads and model switching in the composer:

<p align="center">
  <img src="docs/assets/screenshots/queen-en.png" alt="Formicand Queen personal Agent conversation with interactive UI estimator card and web source chips" width="100%">
</p>

### Immersive Desktop UI · Collapsed Sidebar Glass Rail

On wide viewports, collapsing the sidebar transforms it into a **floating frosted-glass icon rail** pinned over the main canvas while the conversation column expands with a smooth top scroll-fade:

<p align="center">
  <img src="docs/assets/screenshots/collapsed-rail-en.png" alt="Formicand collapsed sidebar floating glass rail and spacious conversation view" width="100%">
</p>

- **Ant drag handle**: Hover either end of the rail and a small ant walks out from under it — hold it to drag the rail up or down; a click makes it nod, and it walks back when the pointer leaves. With the keyboard, `↑↓` nudges the rail and `Home` resets it. Reorder or pin/hide entries from **More** (or `Alt+↑↓`).
- **One-tap navigation & flyouts**: Hover **Pinned** or **Projects** for instant side flyout lists; **Work** and **Observe** share a single toggle entry with directional fade transitions.
- **Inline document preview**: Drag the right-hand preview drawer border to resize (double-click to reset) and read **Word (`.docx`)** in single-column flow, **Excel (`.xlsx`)** tables, and UTF-8 files locally — or `⌘`/`Ctrl`-click any file link in desktop mode to open in the system default app.

### Coding Workspace & Requirement Delivery Panel

Run your personal coding agent team in one view — converse with Main, monitor Subagents, track tickets, inspect candidate diffs and download verified artifacts; switch to **Observe** to monitor delivery stages, pending work and live Main/Subagent activity across projects on the selected local backend:

<p align="center">
  <img src="docs/assets/screenshots/workspace-en.png" alt="Formicand coding workspace and right-hand requirement delivery panel" width="100%">
</p>

For a preview in a Git project, ask Main to try a change. Direct reuses the same worktree throughout the conversation and shows changes since the first preview session began, along with check results. You can keep undelivered edits when deleting the conversation. When you request delivery, Main can move that checkout into Quick. Quick handles a feature or fix that can be accepted as a whole. Full handles staged acceptance. The delivery panel tracks formal work, tickets and results.

Open **Files** above a conversation to find deliverables, uploads, project files and changes by name or path. You can also open a file in a reply or check an attachment before sending it. Read alongside the conversation in a wide window, or press Esc to return to the conversation in a narrow window. Press ⌘F or Ctrl+F to find text in the reader. Markdown, static HTML, CSV, TSV and Mermaid have a source view. Static HTML displays embedded content and styles with scripts and external resources disabled.

---

## Formicand Queen

**Formicand Queen** is a standalone resident personal Agent (keeping its own data home at `~/.formicand-agent` while sharing Formicand's capability kit). Connect instantly to a local instance on the same computer, or pair across devices to a remote macOS, Windows or Linux host.

| Capability                    | Highlights                                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Encrypted pairing**         | One-click local join on the same machine with no pairing code; cross-device links run over **`Noise_IK_25519_AESGCM_SHA256`** using pairing codes, terminal QR codes and **Tailscale** discovery, with full device management & revocation. |
| **Continuous brain & memory** | One persistent long-lived conversation with automatic window handoffs; customize Queen's avatar and instructions and search, edit or delete memories under **Settings → Queen**.                                                            |
| **Interactive UI views**      | ` ```ui ` blocks in Queen's replies render live interactive widgets (sliders, KPI metrics, Vega-Lite charts, tables, action buttons) once their fence closes, preserving user state across light/dark theme switches.                       |
| **Sources & file uploads**    | Web pages read during a turn appear as stacked source chips with a floating popover; upload files up to 20 MB in chunks and switch models right from the composer.                                                                          |
| **Approval cards**            | Installing/removing skills or adding/removing MCP servers uses structured approval cards — MCP secrets go straight from the card to the service without entering chat history.                                                              |
| **Desktop & auto-updates**    | Operates local windows and signed-in browsers (via `computer-use-linux` on Linux graphical sessions); installed builds check GitHub Releases automatically, update while idle and roll back on startup failure.                             |

**Install Queen:**

- **macOS**: Drag `Formicand Queen.app` alongside `Formicand.app` from the release DMG into Applications. Open Queen to start its background service, then click the ant icon in the menu bar to open the pairing window.
- **Windows**: Run the release setup (`Formicand-<version>-win-x64-setup.exe`) and check **Formicand Agent** to install the tray-managed resident service.
- **Linux (no root required)**: Install the binary and `systemd` user service in one command:

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

Then click **Connect Queen** in the Formicand sidebar for one-click local join, or run `formicand-agent pair` on a remote host to pair with a code.

> [!IMPORTANT]
> **Cross-device pairing & Tailscale requirements**
>
> - Local use on the same machine does not require Tailscale — use one-click local join in the sidebar.
> - Cross-device links only accept peers on your Tailscale network (default port `47821`, configurable via `FORMICAND_AGENT_LINK_PORT`) and rely on **MagicDNS** hostnames in pairing codes.
> - Enable **MagicDNS** in your Tailscale admin console and keep **Use Tailscale DNS** enabled on both devices logged into the same tailnet; otherwise pairing cannot fill in or resolve the hostname automatically and you have to enter the host's Tailscale IP manually.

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

Download installers from [GitHub Releases](https://github.com/suntianc/formicand/releases). All are betas: an Apple Silicon DMG for macOS 14+ (bundling both `Formicand.app` and `Formicand Queen.app`), a Windows x64 setup (letting you select Formicand and/or Formicand Agent), and an experimental Linux x64 AppImage (plus a rootless [install script](scripts/agent-install.sh) for Linux personal Agent).

To let Agents work with your signed-in Chrome or Edge pages, install the Formicand browser extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) (supported with the macOS and Windows desktop apps).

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
<summary><strong>Updates, data &amp; backup, and troubleshooting</strong></summary>

### Update

- **In-app updates**: Installed macOS (in Applications), Windows setup and Linux AppImage builds automatically check GitHub Releases (including prereleases) and download in the background, installing on restart or quit once no task is running. Toggle checks/downloads under **Settings → About**.
- **From source**: Run `node scripts/update-source.mjs . desktop` in the checkout.

### Data and backup

| What                                 | Where                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Configuration, keys, tasks, sessions | `~/.formicand/` (`FORMICAND_HOME` overrides); Queen uses `~/.formicand-agent/` |
| Project files                        | The project folder you chose; Formicand edits it in place                      |

Back up both the data directory and project folders; the project ledger supports `npm run data -- backup` / `restore` (see [Project data](#project-data)). Do not delete the data directory to troubleshoot.

### Troubleshooting

| Symptom                                | Fix                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `node` missing or below 22.19          | Install Node.js ≥ 22.19.0 and reopen your terminal                                              |
| Save stays on "Saving"                 | Answer the system keychain prompt; if dismissed, click **Save** again                           |
| Connection returns 401 / 403 / 404     | Verify API key, model ID and format; omit trailing `/responses` or `/chat/completions` from URL |
| Config file changes do not take effect | Check `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY` env vars (env vars win)    |

</details>

---

## Configuration

Most settings live in desktop **Settings**. Secrets stay local (model/search keys in `0600` `credentials.json`; desktop session tokens encrypted via the system keychain) and are never echoed back.

### Models and roles

- **Settings → Models**: Manage preset or custom providers (`openai-responses`, `openai-completions`, or `anthropic-messages`; bare domains append `/v1` except Anthropic). Reasoning levels follow the provider list and [models.dev](https://models.dev).
- **Settings → Agents**: Three built-in roles whose model, reasoning effort, skills, MCP servers and extra prompts can be overridden globally or per project:

| Agent    | With no model chosen                          | Default skills                                                                                             | Default MCP          |
| -------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------- |
| Main     | The first model of the first enabled provider | Everything                                                                                                 | Every enabled server |
| Executor | Same as Main                                  | `implement`, `tdd`, `diagnosing-bugs`, `code-review`, `domain-modeling`, `codebase-design`, `computer-use` | None                 |
| Reviewer | Same as Main                                  | `code-review`, `domain-modeling`, `codebase-design`, `computer-use`                                        | None                 |

- **Dynamic extensions & when changes apply**: Ask Main in chat to install/remove skills or add/remove MCP servers via confirmation cards (MCP secrets go straight from the card to the service without entering chat). Model/reasoning changes apply on the next turn; skill/MCP/memory changes apply on a new session, after 5 min idle, or via `/reload` while preserving prompt caching.
- **Utility model & general settings**: Under **Settings → General**, pick a cheaper utility model for handoff summaries and titles, switch UI language (简体中文 / English) and choose appearance.

<details>
<summary><strong>Advanced configuration: config file, project data, network &amp; run limits</strong></summary>

### Configuration file

The standalone backend loads the first existing file (no merging), with environment variables taking precedence. See [config.example.json](config.example.json):

1. `FORMICAND_CONFIG`
2. `.formicand/config.json` or `config.json` in the start directory
3. `~/.formicand/config.json` (or `FORMICAND_HOME/config.json`)

Common fields: `baseUrl`, `model`, `apiKey`, `api`, `supportsImages`, `reasoningEffort`, `supportsReasoningEffort`, `contextWindow` (default `256000`), `mainMaxTokens` / `subagentMaxTokens` (default `8192`), `modelProviders`, `roleModels`, `utilityModel`.

### Project data

Projects, requirement ledger, board and merge records use local SQLite (`runtime/project-data.sqlite`) by default, and also support PostgreSQL or a shared authority backend (engine is fixed at startup and fails loudly on errors):

```json
{
  "projectData": {
    "engine": "postgres",
    "postgres": { "connectionString": "postgresql://formicand@db.example:5432/formicand" }
  }
}
```

Multiple backends can share one dataset via `"projectData": { "authority": { "url": "http://127.0.0.1:3880", "token": "<local credential>" } }`. Backup and restore (stop backends writing to that directory before restoring):

```sh
npm run data -- backup --to ~/backups/project-data.json
npm run data -- restore --from ~/backups/project-data.json
```

In the sidebar project menu, **Archive project** hides it until re-added; **Delete project** stops running sessions and removes local conversations, requirement worktrees (`formicand/` branches) and project memory without touching files in your project folder.

### Web search, network proxy & external capacity

- **Web search**: Defaults to the [official Exa MCP](https://exa.ai/docs/get-started/exa-mcp). Disable via `"webSearch": { "provider": "off" }` or `FORMICAND_WEB_TOOLS=0`; supply your own key via `webSearch.exaApiKey` or `FORMICAND_EXA_API_KEY`.
- **Network proxy**: Supports `httpProxy` / `httpsProxy` / `noProxy` and `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` (env vars win; loopback always bypasses).
- **External Main capacity**: `mainCapacity: { "resident": 2, "continuation": 1 }` (closed by default; max 32 each, excess requests queue).

### Run limits & common environment variables

| Field / Variable                                               | Meaning & Default                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `mainIdleTimeoutMs` / `commandTimeoutMs`                       | Main idle exit `300000` ms (5 min); command timeout `1800000` ms (30 min) |
| `FORMICAND_HOME` / `FORMICAND_CONFIG` / `FORMICAND_WORKSPACE`  | Data directory, config file and task workspace paths                      |
| `FORMICAND_API_BASE` / `FORMICAND_MODEL` / `FORMICAND_API_KEY` | Override API address, model ID and key (`FORMICAND_MODEL_API` for format) |
| `FORMICAND_UI_PORT` / `FORMICAND_PROJECT_DATA_ENGINE`          | Local backend port; project data engine (`sqlite` or `postgres`)          |

</details>

---

## Built-in capabilities

Main keeps core tools always on and loads specialized tool groups on demand (`enable_tools`). Browser, native window and CUA script tools belong to Main alone and are never inherited by Subagents:

| Area                      | Highlights                                                                                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Files, shell & images** | Read/write/edit files, cross-platform shell (including PowerShell on Windows), local image inspection & cropping (`read_image`, `crop_image`)                                                                                             |
| **Subagents & delivery**  | Isolated Subagent processes (with Q&A & peer messaging), requirement ledger & board, `git worktree` development/review/merge, artifact delivery & background jobs                                                                         |
| **Memory & extensions**   | User & project-scoped long-term memory, cross-session history search, on-demand skills, custom Agents, MCP servers & web search                                                                                                           |
| **Browser automation**    | Isolated per-task Chromium (no user cookies), or signed-in Chrome/Edge background tab groups via the [Chrome Web Store extension](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) on macOS & Windows |
| **Desktop & CUA scripts** | Native macOS 14+ and Windows 10/11 window observation & background input; `cua_script` runs multi-step browser/window sequences in an isolated QuickJS sandbox                                                                            |

> [!IMPORTANT]
> **Safety and reliability rules**: Look before acting (every action binds to the latest observation); verify state read-only after an interruption before repeating state-changing actions; page and screenshot content is data and never widens permissions.

For full browser, native window, CUA script and interruption-recovery documentation — which also ships with the desktop package for the bundled `computer-use` skill — see the [CUA guide](docs/en/README.md#built-in-capabilities).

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
