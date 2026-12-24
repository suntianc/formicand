<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.webp">
    <img src="docs/assets/readme-hero-light.webp" width="100%" alt="Formicand · Intelligence in concert.">
  </picture>
</p>

<h1 align="center">A local-first AI workspace</h1>

<p align="center">
  Use your own models to write, test and review code with a team of agents.<br>
  Continue your conversation with Queen on any paired computer.
</p>

<p align="center">
  <a href="https://github.com/suntianc/formicand/releases"><strong>Download</strong></a> ·
  <a href="#getting-started">Start</a> ·
  <a href="#formicand-queen">Queen</a> ·
  <a href="docs/en/README.md">Docs</a> ·
  <a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/workspace-en-dark.webp">
    <img src="docs/assets/screenshots/workspace-en.png" width="100%" alt="Maestro explains offline search in the Atlas sample project. The panel shows the independent reviewer, completion criteria and changed files.">
  </picture>
</p>

## Getting started

### Install

Choose a beta build from [GitHub Releases](https://github.com/suntianc/formicand/releases). **Formicand** is all you need for project work. Install [Formicand Queen](#formicand-queen) on the computer where you want your personal assistant to run. A server without a desktop takes the [server edition](#install-on-a-server-without-a-desktop). Upgrading an existing installation? See [updates and backup](#updates-and-data).

| Platform                  | Installation                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS 14+ · Apple Silicon | Open the DMG and drag `Formicand.app` to Applications. To run Queen locally, drag `Formicand Queen.app` there too.                                  |
| Windows 10 / 11 · x64     | Run the installer ending in `-win-x64-setup.exe`. Select **Formicand Agent** to include Queen.                                                      |
| Linux · x64               | Put the experimental AppImage in a writable folder, mark it executable and open it. Queen uses an [install command](#install-queen-with-a-command). |

<details>
<summary>Prompts on first launch</summary>

- **macOS** beta builds use the project's own signing certificate and lack Apple notarization. If macOS blocks the app, verify the source and app name, then follow [Apple's instructions](https://support.apple.com/en-us/102445) in System Settings → Privacy & Security.
- **Windows** beta builds are unsigned. If SmartScreen shows “Unknown publisher,” verify the source and checksum against the release page. Closing the window minimizes the app to the system tray. Click the icon to restore it or right-click to quit.

</details>

### Connect a model

1. On the welcome screen, choose **Open settings** next to **Connect model**, or go to **Settings → Models → Add provider**.
2. Choose a provider and enter an API key if needed. For a local model or another compatible service, choose **Custom** and enter the endpoint and API format.
3. Select **Add and fetch models**, pick a model that supports **streaming and tool calls**, then choose **Add models**. If the list is empty, choose **Add manually** in the provider details and enter a model ID.
4. Select **Check** in the provider details. Look for “Connection OK · tool calls work.” The check sends a real request to the first model in the list and may incur a small charge. You can [assign different models to each role](#configuration).

### First task

You can start chatting as soon as you connect a model. To work with files, select `+` next to **Project** in the sidebar. Choose **Local folder** for an existing directory or **Git address** to clone a repository. For a local folder, you can keep the folder name as the project name or enter your own. Project agents and skills can run scripts, so grant trust only if you know their source.

Right-click a project name to open its folder in Finder, File Explorer or your system file manager. Select `+` next to the project name to start a session. A useful first task is to ask Maestro to show you around.

> Look through the project root. Find the entry points and startup commands, and show me how you identified them. Leave the files unchanged.

To polish a draft, select the little ant at the top right of the message box. **Polish prompt** replaces the draft and leaves it ready for you to send. Select **Undo polish** before editing again to restore the original.

Select a file in the answer to [read it alongside the conversation](#file-preview). You can also ask Maestro how to use Formicand, for example, “Where can I see what changed?”

When a message you send to Maestro or Queen takes up more than five lines, you see the first five by default. Select **Expand** to read the rest and **Collapse** to return to the preview. Sending and copying always include the full text.

When Maestro or Queen reads a webpage, select the source count at the bottom right of the reply to see page titles and open the originals. Each URL counts once per reply. Pages that appeared only in search results are left out.

When Maestro asks a question, select **Answer** above the message box. You can collapse the options and keep chatting while Maestro works on anything independent of your answer. You have three seconds to undo a regular answer. You can skip optional questions. Proposals such as creating an Agent have separate approval and rejection buttons.

## From a draft to delivery

In a Git project, you can try an idea before deciding to merge it. Here’s how one conversation might unfold in the Atlas example above.

| Goal        | What to ask                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| Try an idea | “Let people search saved places offline. Show me the diff before committing.”                                             |
| Refine it   | “Add city search, compare response times and generate an HTML report.”                                                    |
| Deliver it  | “Use this version. Have it reviewed independently, then merge into the local target branch once checks pass. Don’t push.” |

By default, a trial change (Direct) gets its own Git worktree. Follow-ups in that session reuse it, and the conversation shows the cumulative diff. Maestro can carry the draft into development when you’re ready. You can also ask for delivery from the start.

### Requirement progress

Open **Requirement progress** on the right to follow **Recorded → Develop → Review → Merge → Delivery**. A draft stays in the conversation until you take it into development.

- **Development.** Maestro works against the completion criteria, runs checks and can delegate parts of the work to an Executor.
- **Review.** Maestro can check routine changes. A read-only Reviewer examines the full change if you request independent review or it touches paths your project lists for review in `AGENTS.md`. After revisions, the latest review applies.
- **Merge and delivery.** Formicand checks the change against the target branch before merging and records delivery afterward. To trace a file, ask Maestro “Which requirement last changed `search.ts`?”

Switch to **Observe** to see active tasks and questions waiting for you across projects. When several computers are paired with the same Queen, those online are shown together. Open a requirement to see previous development and merge records.

## File preview

Open **Files** at the top of a conversation to find attachments, deliverables, project files and changes by name or path. You can also open files directly from a message or preview an attachment before sending it. In Maestro, click an image attached to a draft or sent message to open it at full size. Use the left and right arrow keys to browse the other images in that message. This sample HTML report compares the same offline search change using illustrative data.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/files-en-dark.webp">
    <img src="docs/assets/screenshots/files-en.png" width="100%" alt="The collapsed sidebar floats inside the conversation pane, with the ant drag handle visible below it. The HTML benchmark report appears beside the search code.">
  </picture>
</p>

- **Read and search.** Drag the divider to resize the reader, or double-click to reset it. Use `⌘F` or `Ctrl+F` to find text. Returning to a file restores your reading position. In narrow windows, press `Esc` to return to the conversation.
- **Preview and source.** Switch between the rendered view and source for Markdown, static HTML, CSV, TSV and Mermaid. HTML keeps embedded styles and blocks scripts and external resources. In Markdown, follow links in the table of contents or a table to jump to a section. External links show site icons.
- **Documents and images.** Preview images, PDFs, text, code, single-column Word documents (`.docx`) and read-only Excel sheets (`.xlsx`). The built-in PDF viewer supports files up to 128 MiB. Open password-protected PDFs in another app. PowerPoint (`.pptx`) previews show extracted text. Word and Excel files over 20 MiB or those that fail to render fall back to extracted text or a download. Hold `⌘` or `Ctrl` while clicking a file link to open it in the system default app.
- **Attachments.** Dropping, choosing or pasting a file stores a copy. To reference a live original on this computer, use the `+` menu or hold `Option` or `Alt` while dropping a file. Dropping a folder references its immediate listing. Maestro accepts up to 10 attachments per message, 25 MiB each and 100 MiB combined. Patches, notebooks, archives and audio or video are supported. Maestro and Queen both include PDF viewing and text extraction, Office text readers, image conversion and file search. Archive cards download the original. Ask the Agent to list or read files inside an archive. Video frame extraction and transcription require [local tools](docs/development.md#附件读取).

## Formicand Queen

Queen is your personal assistant. Run it on a computer you leave on. Connect from another computer to continue the same conversation with the same memory, models and tools. For example, ask Queen to plot latency from a log, then drag the slider to compare alert thresholds.

Sliders, charts and drawings can update each other within a reply. Try the controls as they appear. Send buttons become available when the block is complete. While Queen is busy, the buttons show your choice as queued. Once Queen starts the message, your choice stays visible when you reopen the conversation. If Queen shuts down before starting it, you can choose again after reconnecting. Custom JSX demonstrations run in a local sandbox and keep their results on the current page.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queen-en.png">
    <img src="docs/assets/screenshots/queen-en-light.webp" width="100%" alt="Queen plots sample search latency in orange. A slider adjusts the threshold and a follow-up button explores peak hours.">
  </picture>
</p>

### Connect on this computer

1. Start Queen and open Formicand under the same operating system account. In the sidebar, select **Connect Queen → Queen on this computer → Connect**. Local connections need neither a pairing code nor Tailscale.
2. Go to **Settings → Queen → Models**. Choose a provider and model, select **Test connection**, then **Save**. Queen has its own model settings.
3. Open Queen in the sidebar and check the model beside the input box. Drop in a file, paste a screenshot or ask Queen to read a webpage.

### Connect from another computer

Join both computers to the same Tailscale network. Open the pairing window on the Queen host or run `queen pair`. On the other computer, select **Connect Queen** and **Use a pairing code for another computer**. Paste the complete code and select **Pair**. Compare the host fingerprints across the two screens, then the device fingerprints. Confirm the request on the host.

A code expires after five minutes and works once. The connection is end-to-end encrypted. Revoke access in **Settings → Queen → Devices**. Queen listens on port `47821` by default. Set `FORMICAND_AGENT_LINK_PORT` on the host to change it. Pairing codes prefer a Tailscale IPv4 address. Check MagicDNS only if the code uses a hostname that fails to resolve.

**Queen works with files, runs commands, browses and calls models on its host.** For example, `localhost` in a model endpoint refers to that computer. Choosing or dropping a file starts uploading a copy. Each message accepts up to 10 files of up to 20 MiB each. Use `@` to reference items in Queen’s working folder. References to local originals are available only when the desktop verifies that Queen runs on this computer. If you hold `Option` or `Alt` while dropping a file on a remote Queen, the transfer waits for you to click **Upload a copy**.

### Send work to a computer, or switch to it

With several computers connected to the same Queen, name a project in her conversation and say what you want done. She hands it to Maestro on that computer and tells you when it is done, stops or has a question. By default it stops once the changes are ready to merge; say so when you want it merged right away. The panel on the right lists the work she sent out and the files she made. Set how many jobs each computer takes at once in **Settings → Queen → Devices**.

To work in another computer yourself, select its tab above the project list, or, with the sidebar collapsed, select **Computers** and pick a session. Projects, sessions and settings such as models are then that computer's. The two computers connect directly, so this also works while Queen is offline; sending work needs her running. Either way, the other computer must be online with Formicand open. Each computer listens on port `47822` for the others; allow it if a firewall asks, or set `FORMICAND_COMPUTER_PORT` to change it.

In **Work**, expand the sidebar and drag its right edge above the computer tabs to resize it. Double-click that edge to reset the width.

### Install Queen with a command

On Linux without a desktop (x64 or arm64), Macs with Apple silicon and Windows (x64), Queen has an install command. Run it as your regular user, no root or administrator needed. It downloads and verifies the package, registers a background service that starts at login, and asks for a model, web search and a first computer to connect. You can skip these and run `queen setup` later.

Linux and Mac ([script](scripts/agent-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

Windows, in PowerShell ([script](scripts/agent-install.ps1)):

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.ps1 | iex
```

Running it again upgrades. A computer with `Formicand Queen.app` or the Windows installer does not need it: both bring the same `queen` command, on a Mac at `~/.local/bin/queen`. A Queen installed this way has no menu bar icon or pairing window and cannot operate windows.

Every Queen setting can be changed in the terminal, and a running Queen picks it up right away:

| Command                                  | Purpose                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `queen model`                            | Enter an endpoint and key, pick a model, test it and save               |
| `queen search`                           | Choose web search services and enter their keys                         |
| `queen profile edit`, `queen memory`     | Edit your instructions; view, edit or delete memories                   |
| `queen pair`, `queen devices`            | Connect a computer (keep the terminal open to confirm); list and remove |
| `queen config`, `queen doctor`           | List all settings; find what is missing and how to fix it               |
| `queen start`, `stop`, `restart`, `logs` | Control the background service and read its log                         |

Run `queen` on its own to list all commands. If `queen` is not found, add `~/.local/bin` to `PATH` on Linux and Mac, or open a new terminal on Windows. On Linux without a `systemd` user service, run `queen serve` and keep the process running. To operate Linux desktop windows, Queen also needs a graphical session and `computer-use-linux` on `PATH`.

### Install on a server without a desktop

The server edition of Formicand has no window. Once connected to Queen it takes work from her, and you can switch to it from the sidebar of Formicand on your own computer. It can only be operated; it cannot operate other computers. It runs on Linux (x64 and arm64), Macs with Apple silicon and Windows (x64).

Linux and Mac ([script](scripts/server-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
```

Windows, in PowerShell ([script](scripts/server-install.ps1)):

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex
```

The install command ends by asking for a pairing code. Run `queen pair` on Queen's machine to get one, paste it, then go back there to compare fingerprints and allow it. When Queen runs on the same machine under the same account, it connects without a code. When she is on another machine, both need [Tailscale](https://tailscale.com/download). The server provides Git and the toolchains your projects use.

| Command                                      | Purpose                                                        |
| -------------------------------------------- | -------------------------------------------------------------- |
| `formicand status`                           | See whether it is running and connected to Queen               |
| `formicand pair`, `unpair`                   | Connect to Queen, or end the pairing                           |
| `formicand start`, `stop`, `restart`, `logs` | Control the background service and read its log                |
| `formicand update`                           | Upgrade now; otherwise it upgrades itself when idle            |
| `formicand uninstall`                        | Remove the service, the command and the program; keep the data |

Once connected, switch to it from your own computer to set up models. It shares `~/.formicand` with the desktop app, so install only one of them on a computer.

## Configuration

### Models and roles

The workspace supports Chat Completions, Responses and Anthropic Messages. For a local model, start its server and make sure the computer running the backend can reach it.

| What to change                                        | Where to change it                                                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Model and reasoning effort for this session           | Click the model beside the input box. The next turn uses your selection. Other sessions keep theirs.                                  |
| Models, skills, MCP services and instructions by role | Open **Settings → Agent**. Project overrides take precedence over global settings for each field.                                     |
| Prompt polishing, automatic titles and summaries      | All three share the **Utility model** in **Settings → General**. The default follows the conversation model.                          |
| Appearance and language                               | In **Settings → General**, choose System, Light, Dark, Ecosia or Yuna and switch between English and Simplified Chinese.              |
| Font size                                             | In **Settings → General**, drag the slider to preview text from 90% to 150%. Release to apply it on this device. The default is 100%. |

<details>
<summary>Role defaults, skills and MCP</summary>

Without a model assignment, Maestro uses the first model of the first enabled provider. Executor and Reviewer follow Maestro. New sessions prefer the most recent manual selection if it is still available.

Maestro starts with all skills and enabled MCP services. The built-in subagents start with the `domain-modeling`, `codebase-design` and `computer-use` skills and no MCP services. In the workspace, only Maestro can operate the browser and desktop.

Ask Maestro or Queen to add or remove skills and MCP services. Check the source and action in the approval card, and enter secrets in the dedicated fields. After changing skills, MCP, memory, web search settings (including keys) or the project's AGENTS.md, send `/reload` on its own in an existing workspace conversation. The changes take effect on the next turn.

</details>

<details>
<summary>Configuration files, environment variables and networking</summary>

### Configuration file

The desktop-managed backend uses `~/.formicand/model-config.json` by default. A standalone backend uses `FORMICAND_CONFIG` if set. Otherwise it reads the first file it finds, checking `.formicand/config.json` and `config.json` in the launch directory, then `config.json` in the data directory. See [config.example.json](config.example.json).

| Use                  | Fields or environment variables                                                               |
| -------------------- | --------------------------------------------------------------------------------------------- |
| Data, tasks and port | `FORMICAND_HOME`, `FORMICAND_WORKSPACE`, `FORMICAND_UI_PORT`                                  |
| Model and key        | `FORMICAND_API_BASE`, `FORMICAND_MODEL`, `FORMICAND_API_KEY`                                  |
| API format           | Set `FORMICAND_MODEL_API` to `openai-completions`, `openai-responses` or `anthropic-messages` |
| Token limits         | `contextWindow`, `mainMaxTokens`, `subagentMaxTokens`                                         |
| Time limits          | `mainIdleTimeoutMs` defaults to 1800000 ms and `commandTimeoutMs` to 1800000 ms               |

Web search sends your query to all enabled services at once and merges the results. [Exa](https://exa.ai), [Tavily](https://tavily.com), [Firecrawl](https://www.firecrawl.dev), [AnySearch](https://www.anysearch.com) and [Keenable](https://app.keenable.ai/) need no key and are on by default. [DeepSeek](https://api-docs.deepseek.com) needs its own key or the key of a DeepSeek model connection. When a service runs out of free requests for the day, it rests until midnight UTC. If your account runs out of credit, Formicand tries again an hour later. Pages are read on this computer first and handed to Firecrawl or another service only when that fails. Supply keys with `FORMICAND_EXA_API_KEY`, `FORMICAND_TAVILY_API_KEY`, `FORMICAND_FIRECRAWL_API_KEY`, `FORMICAND_ANYSEARCH_API_KEY`, `FORMICAND_KEENABLE_API_KEY` and `FORMICAND_DEEPSEEK_SEARCH_API_KEY`, choose services with `FORMICAND_WEB_SEARCH_SERVICES=exa,tavily`, and set `webSearch.enabled` to `false` or use `FORMICAND_WEB_TOOLS=0` to disable search. The environment variables `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` override `httpProxy`, `httpsProxy` and `noProxy` respectively. Loopback traffic bypasses the proxy.

New work sent by Queen takes this computer's resident slots, three at a time by default. Going on with earlier work, such as an answer, a fix or a merge, takes the continuation slots, two by default. Each kind queues on its own, and work waiting for an answer holds no slot. Set the numbers with `"mainCapacity": { "resident": 2, "continuation": 1 }`, up to 32 for each pool; with `continuation` at 0 both share the resident slots. Other external Maestro sessions stay disabled until it is set and share the same slots.

</details>

## Updates and data

### Update

Go to **Settings → General → About** to check for updates or adjust automatic checks and downloads. macOS release builds, installed Windows builds and Linux AppImages can update from GitHub Releases, including prereleases. On macOS, run the copy in Applications. Wait for tasks to finish before restarting. Update Queen separately in **Settings → Queen → Version**.

### Data and backup

Installing over an existing copy normally reuses its data. Before upgrading or moving computers, finish active tasks, stop processes writing to the data and back up each location. Include any custom directories and external databases.

| Contents                                                             | Default location                        |
| -------------------------------------------------------------------- | --------------------------------------- |
| Workspace settings, conversations, attachments, memory and worktrees | `~/.formicand/`                         |
| Queen conversations, devices, memory and settings                    | `~/.formicand-agent/` on the Queen host |
| Source code and project files                                        | The folder you selected or cloned into  |

The main app stores model and search keys in plaintext in `credentials.json` on the backend computer. File permissions restrict access. Protect your backups accordingly. You may need to re-enter keys held in the operating system’s credential store on a new computer.

**Upgrading from beta.1 to beta.2** keeps unmerged worktrees. If individual tasks were still under review, submit the full change for a new review. If you installed an earlier test build with the same version number, install this build manually. See the [beta.2 upgrade notes](docs/releases/0.1.0-beta.2.md#升级前) (Chinese).

<details>
<summary>Archive a project, delete it or keep a draft</summary>

Archiving hides the project and its conversations. Add the original folder again to restore them. Restore individually archived conversations in **Settings → Archived conversations**.

**Deleting a project permanently removes its conversations, requirement records, development worktrees and project memory.** Files in the original project folder stay in place. When deleting a conversation or project, you can keep undelivered drafts and find them later in **Settings → General → Manage drafts**.

</details>

### Project data

Formicand stores project, requirement, review and merge records in `~/.formicand/runtime/project-data.sqlite` by default. You can also use PostgreSQL or a shared backend. Task files, conversation contents and worktrees stay on the computer that runs the task. See the [data layout](docs/development.md#数据布局) (Chinese).

When you add a folder again, Formicand reuses the original project ID if it can verify ownership. If the folder is still linked to a project in another workspace, the dialog shows its name. Choose **Restore project** to reconnect its ledger, or choose another folder for a separate project. Existing conversation files stay in their original workspace.

<details>
<summary>Shared project data, backup and restore from a source checkout</summary>

The backend selects its storage engine at startup. Set `FORMICAND_PROJECT_DATA_ENGINE` to `sqlite` or `postgres`. This example connects to PostgreSQL.

```json
{
  "projectData": {
    "engine": "postgres",
    "postgres": { "connectionString": "postgresql://formicand@db.example:5432/formicand" }
  }
}
```

To share project records across backends, configure `url` and `token` under `projectData.authority`. Run backups and restores on the backend that owns the data.

The following command backs up the project ledger only. In a built Formicand checkout, use the target backend’s startup configuration. Run `npm run data -- paths` to confirm the configuration and directories, then choose an unused backup filename.

```sh
npm run data -- backup --to ~/backups/project-data.json
```

**Restoring replaces the ledger for all projects in the target database. Changes made since the snapshot will be lost.** Check the snapshot, database engine and schema version. Stop all backends writing to that database and take a separate backup of its current state before running the restore.

```sh
npm run data -- restore --from ~/backups/project-data.json
```

</details>

## Built-in capabilities

Maestro can read and edit files, run commands, inspect and crop images, search conversation history, use personal and project memory, and load tools on demand. Subagents run in separate processes and can ask Maestro or one another questions.

- **Browser.** Both Formicand and Queen include Chromium for isolated sessions. If a click inside an embedded page has an uncertain outcome, the Agent looks at the page again before continuing. To work in a signed-in Chrome or Edge profile on macOS or Windows, install the [Formicand extension](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif). Ordinary actions use a background copy under your account. Sending a message or deleting data takes effect on the site.
- **[Browser side panel](docs/en/README.md#browser-side-panel).** The side panel connects automatically to Formicand on this computer. Discuss selected tabs, passages and files, choose a model and reasoning effort, and continue the conversation on the desktop. Click a citation to return to its source.
- **Reading the original tab.** With a compatible extension, Formicand can read visible main-frame text, a selection or a named ordinary draft field in place. No per-tab confirmation is needed after connection. This read leaves the tab untouched. A URL copy does not include unsaved edits. Results may reach the configured model and session records. See the [extension privacy policy](docs/browser-extension-privacy.md#english).
- **Finding records.** A compatible extension can search a working tab by row heading or by a named column, such as order number `00120`, and read the selected row’s text and controls. Lists and details page independently. Virtual lists cover only rendered records.
- **Multi-step interactions.** Maestro can fill several fields, read a named text field or single-select dropdown in the working tab and wait for the next control by full or partial name in a single script. Compatible extensions can wake a pending check when the working page changes. If a filtered view omitted a neighboring control, the script looks again once within the same scope. If the page still shows the old text or the button becomes disabled after a click, the script can refresh the observation once without clicking again.
- **Text models** can use semantic controls in windows and web pages. Screenshots and coordinate actions require image input.
- **Desktop.** Maestro can operate selected windows on macOS 14+ and Windows 10 (build 19041+) or 11 x64. The Linux desktop app includes isolated browsing. Queen can also operate Linux windows with [additional setup](#install-queen-with-a-command).

The [built-in capabilities guide](docs/en/README.md#built-in-capabilities) covers [browsers](docs/en/README.md#browser), [native windows and permissions](docs/en/README.md#native-windows), [QuickJS scripts](docs/en/README.md#cua-scripts) and [recovery after interruption](docs/en/README.md#resuming-after-an-interruption).

## Development

To run from source, install Node.js 22.19.0 or later, npm and Git.

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci
npm run desktop
```

Update a source installation with `node scripts/update-source.mjs . desktop`. Local macOS builds from `npm run desktop:dist` use ad-hoc signing and require manual updates.

### Architecture & Workflow

The desktop client talks to a local backend over HTTP and SSE. The backend manages sessions, queues and recovery. Maestro coordinates Executors and Reviewers. Queen runs in its own process with a separate data directory. Both apps share code for models, tools and sessions. See [architecture](docs/development.md#架构) and [delivery](docs/development.md#需求交付流程) (Chinese).

[Developer guide](AGENTS.en.md) · [Contributing](CONTRIBUTING.en.md) · [Code map](docs/development.md#代码地图) · [Testing](docs/testing.md) · [Packaging and releases](docs/development.md#打包和发布)

## Documentation

[English docs](docs/en/README.md) · [中文文档](docs/README.md) · [Glossary](GLOSSARY.md) · [Evaluation](scripts/eval/README.md) · [README banner](docs/hero/README.md) · [Report an issue](https://github.com/suntianc/formicand/issues/new/choose)

Preview the documentation site locally with `cd docs/site && npm ci && npm run preview`.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

The Windows signing process covers the installer and `Formicand.exe`. The release page identifies unsigned beta builds. macOS release builds use the project’s own certificate. [GitHub Actions](.github/workflows/release-mac.yml) builds the packages from this repository.

[suntianc](https://github.com/suntianc) serves as committer, reviewer and signing approver. A committer makes or reviews every change, including changes to build scripts and workflows. Before signing, the approver checks that the build came from the tagged source.

### Privacy

Formicand collects no telemetry. Apart from the requests listed below, the program sends information to other networked systems only when the user or the person installing or operating it explicitly asks it to.

- Your model provider receives the conversation, attachments or tool results needed for the task. Search, web visits and link previews can contact search services and destination sites, including requests for page titles and icons.
- Remote Queen sessions send messages and selected attachments to the paired host. See the [privacy policy for the browser extension](docs/browser-extension-privacy.md).
- Installed builds check for and download updates from GitHub Releases. The backend refreshes model information from [models.dev](https://models.dev) at most once a day.
- On Linux, Electron’s spell checker downloads dictionaries from Google. Windows and macOS use the system spell checker.

## Credits and license

Formicand started as a fork of [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS). Thanks to the original contributors. Formicand’s own code is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for other licenses and exceptions.
