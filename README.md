<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.webp">
    <img src="docs/assets/readme-hero-light.webp" width="100%" alt="Formicand · Intelligence in concert.">
  </picture>
</p>

<h1 align="center">One AI workspace, many computers</h1>

<p align="center">
  Choose your model and write, test and review code with Maestro.<br>
  Ask Queen to <a href="#send-work-to-a-computer-or-switch-to-it">assign tasks</a>, then <a href="#track-work-across-computers">track progress</a> across computers.
</p>

<p align="center">
  <a href="https://github.com/suntianc/formicand/releases">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/download-en-dark.webp">
      <img src="docs/assets/readme/download-en-light.webp" width="332" alt="Download Formicand for macOS, Windows and Linux">
    </picture>
  </a>
</p>

<p align="center">
  <a href="#getting-started">Start</a> ·
  <a href="#formicand-queen">Queen</a> ·
  <a href="#command-line-installation">Command line</a> ·
  <a href="docs/en/README.md">Docs</a>&nbsp;·&nbsp;<a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/workspace-en-dark.webp">
    <img src="docs/assets/screenshots/workspace-en-light.webp" width="100%" alt="Maestro explains offline search in the Atlas project on a MacBook Pro. The panel shows the independent review, completion criteria, changed files and benchmark report.">
  </picture>
</p>

<p align="center"><sub>Screenshots use sample projects and illustrative measurements.</sub></p>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/icon-delivery.svg" width="28" alt=""><br>
      <a href="#from-a-draft-to-delivery"><strong>From a draft to delivery</strong></a><br>
      Try a change, inspect the diff and get a review in one conversation. Merge when you’re happy with it.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/icon-files.svg" width="28" alt=""><br>
      <a href="#file-preview"><strong>Read files as you chat</strong></a><br>
      Open reports, documents and code on the right and keep asking questions on the left.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/icon-computers.svg" width="28" alt=""><br>
      <a href="#send-work-to-a-computer-or-switch-to-it"><strong>Work across computers</strong></a><br>
      Ask Queen to send a task to another computer, or switch to it yourself.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/readme/icon-browser.svg" width="28" alt=""><br>
      <a href="#browser-side-panel"><strong>Ask about web pages</strong></a><br>
      Ask about several pages at once, then follow each citation to the original text.
    </td>
  </tr>
</table>

## Meet the team

<table>
  <tr>
    <td align="center" width="25%" valign="top">
      <img src="docs/assets/readme/role-maestro.webp" width="72" alt=""><br>
      <strong>Maestro</strong><br>
      Leads each project. Talks with you, edits code and runs checks
    </td>
    <td align="center" width="25%" valign="top">
      <img src="docs/assets/readme/role-executor.webp" width="72" alt=""><br>
      <strong>Executor</strong><br>
      Takes development tasks from Maestro in a separate process
    </td>
    <td align="center" width="25%" valign="top">
      <img src="docs/assets/readme/role-reviewer.webp" width="72" alt=""><br>
      <strong>Reviewer</strong><br>
      Read-only. Examines the full change independently
    </td>
    <td align="center" width="25%" valign="top">
      <img src="docs/assets/readme/role-queen.webp" width="72" alt=""><br>
      <strong>Queen</strong><br>
      Stays on one computer, remembers what you tell her and sends work to the others
    </td>
  </tr>
</table>

## Getting started

### Install

Download the installer for your platform from [GitHub Releases](https://github.com/suntianc/formicand/releases). **For local projects, all you need is Formicand.** If you're upgrading, see [updates and backup](#updates-and-data).

- **Multiple computers** — Install Formicand on each computer. Run [Formicand Queen](#formicand-queen) on one you leave on, then connect each computer to the same Queen.
- **Server without a desktop** — Install the [server edition](#install-on-a-server-without-a-desktop) and pair it with Queen. You can then switch to the server from your desktop app.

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

You can chat as soon as you connect a model. To work with project files, start by asking Maestro to show you around the codebase.

1. Select `+` next to **Project** in the sidebar. Choose **Local folder** for an existing directory or **Git address** to clone a repository. You can keep the folder name or enter your own.
2. Project agents and skills can run scripts. Check their source before granting trust. Right-click a project name to open its folder in your file manager.
3. Select `+` next to the project name to start a session. Try sending this message.

> Look through the project root. Find the entry points and startup commands, and show me how you identified them. Leave the files unchanged.

Select a file in the reply to [read it alongside the conversation](#file-preview). When Maestro needs a decision, select **Answer** above the message box. You can collapse the options while Maestro continues work that doesn't depend on your answer.

In **Settings → General → Appearance**, follow the system or choose Light, Dark, Ecosia or Yuna. Adjust the font size on the same page.

<details>
<summary>Polish a draft, check sources or undo an answer</summary>

- Select the little ant at the top right of the message box. **Polish prompt** puts the revision back in the draft for you to send. Choose **Undo polish** before editing again to restore the original.
- Long messages you send to Maestro or Queen show the first five lines. Code blocks longer than 15 lines in replies also fold. Select **Expand** to see the rest. Copying includes the full text.
- Select the source count at the bottom right of a reply to see page titles and open the originals. Each page the agent successfully read counts once per reply.
- You have three seconds to undo a regular answer. You can skip optional questions. Proposals such as creating an agent have separate approval and rejection buttons.
- You can ask Maestro how to use Formicand, for example, “Where can I see what changed?”

</details>

## From a draft to delivery

Imagine you're building Atlas, a map app. You want people to find their saved places offline. In **one conversation**, you can try the change, inspect the diff and read the benchmark report before deciding whether to merge.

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

When several projects are active, switch to [Observe](#track-work-across-computers) to see which tasks need your input.

## File preview

Open `benchmark.html` under **Attachments** in the progress panel. While reading it, ask Maestro “Why does offline search save more time as the collection grows?” Select **Files** at the top of a conversation to find attachments, deliverables, project files and changes by name or path.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/files-en-dark.webp">
    <img src="docs/assets/screenshots/files-en-light.webp" width="100%" alt="The Atlas HTML report opens beside Maestro’s answer and compares remote and local search times for five collection sizes.">
  </picture>
</p>

Drag the divider to resize the reader, or double-click to reset it. Use `⌘F` or `Ctrl+F` to find text. Returning to a file restores your reading position. In narrow windows, press `Esc` to return to the conversation.

<details>
<summary>File formats, attachment limits and references to local files</summary>

- **Preview before sending.** Select an attachment in a draft to open it. In Maestro, click an image to see it at full size. Use the left and right arrow keys to browse the other images in that message.
- **Preview and source.** Switch between the rendered view and source for Markdown, static HTML, CSV, TSV and Mermaid. HTML keeps embedded styles and blocks scripts and external resources. In Markdown, follow links in the table of contents or a table to jump to a section. External links show site icons.
- **Documents and images.** Preview images, PDFs, text, code, single-column Word documents (`.docx`) and read-only Excel sheets (`.xlsx`). The built-in PDF viewer supports files up to 128 MiB. Open password-protected PDFs in another app. PowerPoint (`.pptx`) previews show extracted text. Word and Excel files over 20 MiB or those that fail to render fall back to extracted text or a download. Hold `⌘` or `Ctrl` while clicking a file link to open it in the system default app.
- **Attachments.** Dropping, choosing or pasting a file stores a copy. To reference a live original on this computer, use the `+` menu or hold `Option` or `Alt` while dropping a file. Dropping a folder references its immediate listing. Maestro accepts up to 10 attachments per message, 25 MiB each and 100 MiB combined. Patches, notebooks, archives and audio or video are supported. Maestro and Queen both include PDF viewing and text extraction, Office text readers, image conversion and file search. Archive cards download the original. Ask the Agent to list or read files inside an archive. Video frame extraction and transcription require [local tools](docs/development.md#附件读取).

</details>

## Formicand Queen

Queen is a personal assistant that runs on one of your computers. Connect from another computer and pick up the same conversation with the same memory, model settings and tools. Ask Queen to [send a task to Maestro](#send-work-to-a-computer-or-switch-to-it), or give her a report to analyze directly.

> Use the Atlas report to plot remote and local search latency. Add a slider so I can adjust the alert threshold.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queen-en-dark.webp">
    <img src="docs/assets/screenshots/queen-en-light.webp" width="100%" alt="Queen plots both Atlas search methods with a slider for the alert threshold. The Activity panel shows jobs on two computers and a question waiting for an answer.">
  </picture>
</p>

Move the slider to update the threshold and the line on the chart together. In **Activity** on the right, select a job to read Maestro’s latest reply or open its session. **Files** lists what Queen has made for you.

<details>
<summary>What happens to choices in an interactive reply?</summary>

Sliders, charts and drawings can update each other while a reply is still arriving. You can submit a choice once the block is complete. While Queen is busy the choice is queued. Once she starts processing it, your selection stays visible if you reopen the conversation or switch computers. If Queen shuts down before starting, you can choose again after reconnecting. Custom JSX demonstrations run in a local sandbox and keep their results on the current page.

</details>

### Connect on this computer

1. Start Queen and open Formicand under the same operating system account. In the sidebar, select **Connect Queen → Queen on this computer → Connect**. Local connections need neither a pairing code nor Tailscale.
2. Go to **Settings → Queen → Models**. Choose a provider and model, select **Test connection**, then **Save**. Queen has its own model settings.
3. Open Queen in the sidebar and check the model beside the input box. Drop in a file, paste a screenshot or ask Queen to read a webpage.

### Connect from another computer

1. Join both computers to the same [Tailscale](https://tailscale.com/download) network. On the computer running Queen, open the pairing window or run `queen pair` and leave the terminal open.
2. On the other computer, select **Connect Queen → Use a pairing code for another computer**. Paste the full code and select **Pair**.
3. Compare the host fingerprints across both screens, then the device fingerprints. Approve the request on the host. Computer tabs appear in the sidebar once more than one computer is connected to the same Queen.

**Queen works with files, runs commands, browses and calls models on its host.** For example, `localhost` in a model endpoint refers to that computer. The connection is end-to-end encrypted. Revoke access in **Settings → Queen → Devices**.

<details>
<summary>Pairing codes, ports and sending files to Queen</summary>

- **Pairing codes** expire after five minutes and work once. They prefer a Tailscale IPv4 address. Check MagicDNS only if the code uses a hostname that fails to resolve.
- **Port.** Queen listens on port `47821` by default. Set `FORMICAND_AGENT_LINK_PORT` on the host to change it.
- **Uploading copies.** Choosing or dropping a file starts uploading a copy. Each message accepts up to 10 files of up to 20 MiB each. If you hold `Option` or `Alt` while dropping a file on a remote Queen, the transfer waits for you to click **Upload a copy**.
- **Referencing files.** Use `@` to reference items in Queen’s working folder. References to local originals are available only when the desktop verifies that Queen runs on this computer.

</details>

### Send work to a computer, or switch to it

Open Formicand on the target computer, connect a model and add the project there. Use version 0.2.0 or later for Queen and every computer.

#### Ask Queen to send work

Name the computer, the project and the result you want. For example, you might be reading a report on your workstation while the repository is on your laptop.

> Add offline search to Atlas on my MacBook Pro. Check that P95 stays below 100 ms for 10,000 saved places. Get an independent review and wait before merging.

Maestro uses the target computer’s models, skills and project rules. By default, work stops when the change is ready to merge. Tell Queen if you want to revise, stop or merge it. She’ll let you know when a job finishes or needs input. In **Settings → Queen → Devices**, rename a computer or set its separate limits for new jobs and follow-ups.

#### Switch computers yourself

In **Work**, select a computer tab above the project list. With the sidebar collapsed, select **Computers**, then a computer and a session. To resize the expanded sidebar, drag its right edge above the tabs. Double-click that edge to reset the width.

- Projects, sessions, models, skills and memory belong to the **selected computer**. Settings shows its name. For remote sessions, upload a copy of each attachment. You can only reference a local original when working on that computer.
- Appearance, language and Queen settings stay with the **current window**. Select your own computer’s tab to return.

Queen needs to be online to send work. Paired computers connect directly, so you can still switch while Queen is offline. Keep the target computer online with Formicand running. Direct connections use port `47822` by default. You can change it with `FORMICAND_COMPUTER_PORT`. If the connection fails, check the firewall on the target computer.

### Track work across computers

**Work** shows the selected computer’s projects. **Observe** brings together tasks from all online computers, even as you switch between them. In the example below, the Studio PC is waiting for a decision about a poster. Select **Reply** to open that session on the Studio PC.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/observe-en-dark.webp">
    <img src="docs/assets/screenshots/observe-en-light.webp" width="100%" alt="Observe lists three running tasks across a MacBook Pro and a Studio PC. The Reply button opens a session waiting for an answer on the Studio PC.">
  </picture>
</p>

Choose a computer or project under **Observation scope** to narrow the view. Open **Requirements** for development and merge history, or **Runs** for active tasks. Offline computers show only their connection status.

## Browser side panel

To research offline maps for Atlas, open the API docs for two providers in Chrome or Edge. Select both tabs in the [Formicand extension](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) and ask a question.

> What limits does each provider place on offline caching? Cite the passage that supports each conclusion.

Each tab remembers its own chat. Switching tabs or choosing another chat on the desktop leaves the task running. Return to see the reply stream in and track tool progress. Scroll up to read earlier messages and return to the bottom to follow new text. Continue the same conversation on the desktop and follow citations back to the original pages. The [side panel guide](docs/en/README.md#browser-side-panel) covers installation, choosing a model, attaching files and what to do if the extension still opens a popup.

## Command-line installation

You can run Queen and the Formicand server edition on the same machine. **Queen** hosts your conversation and distributes work. **The server edition** runs tasks in your project directories. Both support Linux (x64 and arm64), Macs with Apple silicon and Windows (x64). Run the installers as your regular user without administrator privileges.

### Install Queen with a command

If you already installed `Formicand Queen.app` or selected Queen in the Windows installer, use the included `queen` command. On macOS it’s at `~/.local/bin/queen`.

Linux and Mac ([script](scripts/agent-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

Windows, in PowerShell ([script](scripts/agent-install.ps1)):

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.ps1 | iex
```

The script downloads and verifies the package, registers a service that starts at login and asks about models, web search and pairing. You can skip setup and run `queen setup` later. Run the installer again to upgrade. The command-line version has no menu bar icon or pairing window. On macOS and Windows it cannot operate desktop windows.

<details>
<summary>Queen commands and startup troubleshooting</summary>

Run these commands on the Queen host. A running Queen picks up changes immediately.

| Command                                  | Purpose                                                   |
| ---------------------------------------- | --------------------------------------------------------- |
| `queen model`                            | Enter an endpoint and key, pick a model, test it and save |
| `queen search`                           | Choose web search services and enter their keys           |
| `queen profile edit`, `queen memory`     | Edit instructions and manage memories                     |
| `queen pair`, `queen devices`            | Pair a computer; list, rename or remove devices           |
| `queen config`, `queen doctor`           | List settings or diagnose configuration issues            |
| `queen start`, `stop`, `restart`, `logs` | Control the background service and read its log           |

Run `queen` on its own to list all commands. If `queen` is not found, add `~/.local/bin` to `PATH` on Linux and Mac, or open a new terminal on Windows. On Linux without a `systemd` user service, run `queen serve` and keep the process running. To operate Linux desktop windows, Queen also needs a graphical session and `computer-use-linux` on `PATH`.

</details>

### Install on a server without a desktop

The server edition accepts jobs from Queen and lets you work on the server from your desktop app. It cannot control other computers. The desktop and server editions share `~/.formicand`, so install only one of them per computer. Install Git and your project’s toolchain on the server first.

Linux and Mac ([script](scripts/server-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
```

Windows, in PowerShell ([script](scripts/server-install.ps1)):

```powershell
irm https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.ps1 | iex
```

1. If Queen runs on the server under the same account, it connects without a code. For separate machines, join both to the same Tailscale network.
2. When the installer asks for a code, run `queen pair` on the Queen host. Paste the code into the server terminal, then compare fingerprints and approve the request on the host. If you skipped pairing during installation, run `formicand pair` on the server.
3. Switch to the server in your desktop app. Add a model under **Settings → Models**. To add a project, enter its full path on the server or clone it from a Git URL.

<details>
<summary>Server commands</summary>

| Command                                      | Purpose                                               |
| -------------------------------------------- | ----------------------------------------------------- |
| `formicand status`                           | See whether it is running and connected to Queen      |
| `formicand pair`, `unpair`                   | Connect to Queen, or end the pairing                  |
| `formicand start`, `stop`, `restart`, `logs` | Control the background service and read its log       |
| `formicand update`                           | Upgrade now or let the service update when idle       |
| `formicand uninstall`                        | Remove the service and program while keeping the data |

</details>

## Configuration

### Models and roles

The workspace supports Chat Completions, Responses and Anthropic Messages. For a local model, start its server and make sure the computer running the backend can reach it.

<details>
<summary>Using the official OpenAI API, or reaching a spending limit</summary>

Choose Responses for the official OpenAI API. For GPT-5.4 and later at `https://api.openai.com/v1`, Formicand sends requests with tools through Responses to keep your reasoning effort, even if you selected Chat Completions. Click **Retry** to resume an affected conversation.

If you reach a spend limit, the error tells you whether it applies to the API key, project or organization. Check that limit in your provider’s dashboard. Once it resets or is raised, click **Retry** in the original conversation.

</details>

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

For multi-computer setups, update Queen and Formicand on each computer. If you installed an early test build with the same version number, install the newer build manually. See the [beta.2 upgrade notes](docs/releases/0.1.0-beta.2.md#升级前) for older reviews (Chinese).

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
- **[Browser side panel](#browser-side-panel).** Discuss pages and passages, check citations and continue the same conversation on the desktop.
- **Text models** can use semantic controls in windows and web pages. Screenshots and coordinate actions require image input.
- **Desktop.** Maestro can operate selected windows on macOS 14+ and Windows 10 (build 19041+) or 11 x64. The Linux desktop app includes isolated browsing. Queen can also operate Linux windows with [additional setup](#install-queen-with-a-command).

<details>
<summary>Reading the original tab, finding records and multi-step interactions</summary>

- **Reading the original tab.** With a compatible extension, Formicand can read visible main-frame text, a selection or a named ordinary draft field in place. No per-tab confirmation is needed after connection. This read leaves the tab untouched. A URL copy does not include unsaved edits. Results may reach the configured model and session records. See the [extension privacy policy](docs/browser-extension-privacy.md#english).
- **Finding records.** A compatible extension can search a working tab by row heading or by a named column, such as order number `00120`, and read the selected row’s text and controls. Lists and details page independently. Virtual lists cover only rendered records.
- **Multi-step interactions.** Maestro can fill several fields, read a named text field or single-select dropdown in the working tab and wait for the next control by full or partial name in a single script. Compatible extensions can wake a pending check when the working page changes. If a filtered view omitted a neighboring control, the script looks again once within the same scope. If the page still shows the old text or the button becomes disabled after a click, the script can refresh the observation once without clicking again.

</details>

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
- Messages and selected attachments sent to a remote Queen go to her host. When you switch to a project on another computer, your messages and uploaded attachments go to that computer. See the [privacy policy for the browser extension](docs/browser-extension-privacy.md).
- Installed builds check for and download updates from GitHub Releases. The backend refreshes model information from [models.dev](https://models.dev) at most once a day.
- On Linux, Electron’s spell checker downloads dictionaries from Google. Windows and macOS use the system spell checker.

## Credits and license

Formicand started as a fork of [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS). Thanks to the original contributors. Formicand’s own code is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for other licenses and exceptions.
