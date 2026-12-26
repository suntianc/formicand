# User guide

[简体中文](../guide.md) | English

For installers, first launch and a first task, see the [product page](../../README.md#getting-started). Screenshots use sample projects and illustrative measurements.

- **Everyday use** — [Start working](#start-working) · [From a draft to delivery](#from-a-draft-to-delivery) · [File preview](#file-preview) · [Browser side panel](#browser-side-panel)
- **Several computers** — [Formicand Queen](#formicand-queen) · [Send work or switch](#send-work-to-a-computer-or-switch-to-it) · [Track work](#track-work-across-computers) · [Command-line installation](#command-line-installation)
- **Settings and data** — [Configuration](#configuration) · [Updates and data](#updates-and-data) · [Built-in capabilities](#built-in-capabilities) · [Privacy](#privacy)

## Meet the team

|                                                                   | Role         | What it does                                                                    |
| ----------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------- |
| <img src="../assets/readme/role-maestro.webp" width="40" alt="">  | **Maestro**  | Leads each project. Talks with you, edits code and runs checks                  |
| <img src="../assets/readme/role-executor.webp" width="40" alt=""> | **Executor** | Takes development tasks from Maestro in a separate process                      |
| <img src="../assets/readme/role-reviewer.webp" width="40" alt=""> | **Reviewer** | Read-only. Examines the full change independently                               |
| <img src="../assets/readme/role-queen.webp" width="40" alt="">    | **Queen**    | Stays on one computer, remembers what you tell her and sends work to the others |

## Start working

### Connect a model

1. On the welcome screen, choose **Open settings** next to **Connect model**, or go to **Settings → Models**.
2. Under **Connect with an API key**, choose a provider and enter an API key if needed. Choose **Custom** for the full list or to enter the endpoint and API format yourself. If you already have a provider, click **Add** next to **API providers**.
3. Select **Add and fetch models**, pick a model that supports **streaming and tool calls**, then choose **Add models**. If the list is empty, choose **Add manually** in the provider details and enter a model ID.
4. Select **Check** in the provider details. Look for “Connected, tool calls available.” The check sends a real request to the first model in the list and may incur a small charge. You can [assign different models to each role](#models-and-roles).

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
- Scroll up to read earlier messages. Collapsing or expanding the left sidebar keeps your place in the conversation. Scroll back to the bottom to follow Maestro’s reply as it arrives.
- Long messages you send to Maestro or Queen show the first five lines. Code blocks longer than 15 lines in replies also fold. Select **Expand** to see the rest. Copying includes the full text.
- Open the activity in a Maestro or Queen conversation to see each command, file name and result. Select a row with an arrow for a preview. Failed commands show the last 12 lines first. Expand a long result to scroll inside it, then select **Collapse** to return to the preview.
- A file read shows the line count for a whole file or the line range for a partial read. Expand the row to see how many lines remain. Hover over the code and select **Copy** to copy all retained lines from this read, without line numbers or the continuation notice.
- Queen marks shortened tool results with **Content truncated**. Counts reflect the original result. Expanding or copying gives you the part Queen kept, including the end of long command output where errors often appear.
- File searches show how many files matched and how many matches were found. The preview lists up to three matches in each of the first two files. Team progress lists unfinished and failed subagents first. Select a web search result’s title to open its source.
- Open a tool row that returned images or screenshots to see them as they were at the time. Captions show the file name, dimensions or click location when available. Queen keeps recent images in memory. After Queen restarts or clears an older image from its cache, you’ll see **Image unavailable** in its place.
- To inspect the arguments and result, hover over a tool row and select **Raw record** at the end. Select it again to return to the formatted view. You can also press `Tab` to reach the button and `Enter` to switch views.
- Select the source count at the bottom right of a reply to see page titles and open the originals. Each page the agent successfully read counts once per reply.
- You have three seconds to undo a regular answer. You can skip optional questions. Proposals such as creating an agent have separate approval and rejection buttons.
- During long tasks, Formicand saves any tool output over 20,000 characters and keeps a link to the original. As the space before a window change runs low, it shortens what each result may keep and limits the total for one step. When older output is cleared, the call and a reference to the original remain. Results from the last three steps normally stay. Maestro can read cleared output back in pages. Recently retrieved material gets temporary protection.
- Maestro can note open questions. During a normal window change, the model summarizes progress. You can still find the original by tool and command. Try asking “Check the original log from running `npm test` in Bash. Did the integration tests run?”
- You can ask Maestro how to use Formicand, for example, “Where can I see what changed?”

</details>

### Inspect a subagent’s work

Select a running subagent under its conversation in the left sidebar. To revisit a finished assignment, expand the process under the corresponding reply in the main conversation and select the assignment. Both open in the same conversation panel.

Read the task Maestro assigned, follow the subagent’s replies and status, or expand a tool call to see its recorded inputs, outputs, and images. The view updates while the subagent works. Long histories appear in batches. Scroll up to see earlier steps.

This view is read-only. Opening a subagent or switching from its details to Queen preserves the main conversation’s unread marker. Choose **Back to chat** or press `Esc` to return to your place in the main conversation and continue your draft.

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
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/files-en-dark.webp">
    <img src="../assets/screenshots/files-en-light.webp" width="100%" alt="The Atlas HTML report opens beside Maestro’s answer and compares remote and local search times for five collection sizes.">
  </picture>
</p>

Drag the divider to resize the reader, or double-click to reset it. Use `⌘F` or `Ctrl+F` to find text. Returning to a file restores your reading position. In narrow windows, press `Esc` to return to the conversation.

<details>
<summary>File formats, attachment limits and references to local files</summary>

- **Preview before sending.** Select an attachment in a draft to open it. In Maestro, click an image to see it at full size. Use the left and right arrow keys to browse the other images in that message.
- **Code references.** Maestro shows the filename and line number together in the text. For example, `L12` next to `week.test.js` means line 12. Hover to see the full path. If a preview is available, select the filename or line number to jump to that line. In lists, explanations move below filenames in narrow windows.
- **Preview and source.** Switch between the rendered view and source for Markdown, static HTML, CSV, TSV and Mermaid. HTML keeps embedded styles and blocks scripts and external resources. In Markdown, follow links in the table of contents or a table to jump to a section. External links show site icons.
- **Documents and images.** Preview images, PDFs, text, code, single-column Word documents (`.docx`) and read-only Excel sheets (`.xlsx`). The built-in PDF viewer supports files up to 128 MiB. Open password-protected PDFs in another app. PowerPoint (`.pptx`) previews show extracted text. Word and Excel files over 20 MiB or those that fail to render fall back to extracted text or a download. Hold `⌘` or `Ctrl` while clicking a file link to open it in the system default app.
- **Attachments.** Dropping, choosing or pasting a file stores a copy. To reference a live original on this computer, use the `+` menu or hold `Option` or `Alt` while dropping a file. Dropping a folder references its immediate listing. Maestro accepts up to 10 attachments per message, 25 MiB each and 100 MiB combined. Patches, notebooks, archives and audio or video are supported. Maestro and Queen both include PDF viewing and text extraction, Office text readers, image conversion and file search. Archive cards download the original. Ask the Agent to list or read files inside an archive. Video frame extraction and transcription require [local tools](../development.md#附件读取).

</details>

## Formicand Queen

Queen is a personal assistant that runs on one of your computers. Connect from another computer and pick up the same conversation with the same memory, model settings and tools. Ask Queen to [send a task to Maestro](#send-work-to-a-computer-or-switch-to-it), or give her a report to analyze directly.

> Use the Atlas report to plot remote and local search latency. Add a slider so I can adjust the alert threshold.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/queen-en-dark.webp">
    <img src="../assets/screenshots/queen-en-light.webp" width="100%" alt="Queen plots both Atlas search methods with a slider for the alert threshold. The Activity panel shows jobs on two computers and a question waiting for an answer.">
  </picture>
</p>

Move the slider to update the threshold and the line on the chart together. In **Activity** on the right, select a job to read Maestro’s latest reply or open its session. **Files** lists what Queen has made for you.

<details>
<summary>What happens to choices in an interactive reply?</summary>

Sliders, charts and drawings can update each other while a reply is still arriving. You can submit a choice once the block is complete. While Queen is busy the choice is queued. Once she starts processing it, your selection stays visible if you reopen the conversation or switch computers. If Queen shuts down before starting, you can choose again after reconnecting. Custom JSX demonstrations run in a local sandbox and keep their results on the current page.

</details>

### Install Queen

Run Queen on a computer you leave on, then connect the others to it from Formicand.

- **macOS** — Drag `Formicand Queen.app` from the Formicand DMG to Applications as well.
- **Windows** — Download the installer from the "Queen" column of the release page. Open it and choose **Install**, then **Pair a device** when it finishes. If you need Formicand as well, the "二合一" (2-in-1) installer sets up both. Both are selected at first; click one to leave it out.
- **Linux or a machine without a desktop** — Use the [install command](#install-queen-with-a-command).

### Connect on this computer

1. Start Queen and open Formicand under the same operating system account. In the sidebar, select **Connect Queen → Queen on this computer → Connect**. Local connections need neither a pairing code nor Tailscale.
2. Go to **Settings → Queen → Models**. Choose a provider and model, select **Test connection**, then **Save**. Queen has its own model settings.
3. Open Queen in the sidebar and check the model beside the input box. Drop in a file, paste a screenshot or ask Queen to read a webpage.

### Connect from another computer

Install Formicand on each computer first. For a server without a desktop, use the [server edition](#install-on-a-server-without-a-desktop).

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
    <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/observe-en-dark.webp">
    <img src="../assets/screenshots/observe-en-light.webp" width="100%" alt="Observe lists three running tasks across a MacBook Pro and a Studio PC. The Reply button opens a session waiting for an answer on the Studio PC.">
  </picture>
</p>

Choose a computer or project under **Observation scope** to narrow the view. Open **Requirements** for development and merge history, or **Runs** for active tasks. Offline computers show only their connection status.

## Browser side panel

To research offline maps for Atlas, open the API docs for two providers in Chrome or Edge. Select both tabs in the [Formicand extension](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) and ask a question.

> What limits does each provider place on offline caching? Cite the passage that supports each conclusion.

Formicand saves the readable text already loaded in each page’s main document. For long pages, Maestro can search the saved text or read it in sections through the last passage. Use **Select** to share just the highlighted passage.

Each tab remembers its own chat. Switching tabs or choosing another chat on the desktop leaves the task running. Return to see the reply stream in. Expand the progress line to see individual actions and any failed calls. Scroll up to read earlier messages and return to the bottom to follow new text.

In the side panel, hover over a citation number to preview the excerpt. Click the number to locate the passage on the page. Expand **Sources** below the reply to see all the excerpts. The [side panel guide](README.md#browser-side-panel) covers keyboard controls, continuing on the desktop, installation, models and attachments.

## Command-line installation

You can run Queen and the Formicand server edition on the same machine. **Queen** hosts your conversation and distributes work. **The server edition** runs tasks in your project directories. Both support Linux (x64 and arm64), Macs with Apple silicon and Windows (x64). Run the installers as your regular user without administrator privileges.

### Install Queen with a command

If you already installed `Formicand Queen.app` or installed Queen with a Windows installer, use the included `queen` command. On macOS it’s at `~/.local/bin/queen`.

Linux and Mac ([script](../../scripts/agent-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/agent-install.sh | sh
```

Windows, in PowerShell ([script](../../scripts/agent-install.ps1)):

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

Linux and Mac ([script](../../scripts/server-install.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/suntianc/formicand/main/scripts/server-install.sh | sh
```

Windows, in PowerShell ([script](../../scripts/server-install.ps1)):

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

| What to change                                        | Where to change it                                                                                                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model and reasoning effort for this session           | Click the model beside the input box. The next turn uses your selection. Other sessions keep theirs.                                                                    |
| Default models for all projects                       | In **Settings → Models → Default models**, click the model beside a role. Maestro uses API providers. Executor, Reviewer and custom agents can also use local programs. |
| Models, skills, MCP services and instructions by role | Open **Settings → Agent**. Project overrides take precedence over global settings for each field.                                                                       |
| Prompt polishing, automatic titles and summaries      | In **Settings → Models → Default models → Utility model**, keep **Same as the session** or choose an API model. There is no reasoning effort setting here.              |
| Appearance and language                               | In **Settings → General**, choose System, Light, Dark, Ecosia or Yuna and switch between English and Simplified Chinese.                                                |
| Font size                                             | In **Settings → General**, drag the slider to preview text from 90% to 150%. Release to apply it on this device. The default is 100%.                                   |

<details>
<summary>Switch models and reasoning effort</summary>

Click the model at the lower right of the composer. The picker opens at your current model. Choose an API provider on the left and a model on the right, or search by model name, ID or provider. Each search result shows its source. **Recently used** stores up to eight choices on this device for each connected computer. Pick one to restore its source, model and effort together. Each source and model pair keeps its latest choice. Unavailable choices are hidden.

Click or drag the slider to change reasoning effort. When switching models, a manual choice moves to the nearest supported level. The slider is hidden when the model has one level or no adjustable effort. Changes take effect immediately and the picker stays open. Use Tab to move between controls, the arrow keys to navigate, Enter to select and Esc to close.

**Default models** saves changes to the model and effort immediately. Choose the inherited option to reset a role. For project overrides, open **Settings → Agent → Manage agents → Project**, select a project, edit the role and click **Save**.

</details>

<details>
<summary>Manage local programs and API providers</summary>

In **Settings → Models**, choose Claude, Codex or Antigravity on the left. Switching computers shows the programs on the selected computer.

- Choose **Sign in via terminal** or **Installation guide** as needed, then **… → Check again**. When the program reports usage, you can see the percentage used and any reset times. The bar changes color above 80%. When Antigravity reports multiple quota groups, the model picker shows the selected model’s group. The program details show all groups.
- Use the switch at the top to enable or disable a program. Each model has a **Default effort** and a **Show** switch. Turn off **Show** to hide it from the picker. Choose **… → Change program path** to enter an absolute executable path or return to **Detect automatically**.
- The program’s **Default permissions** apply unless a role overrides them. **Automatic** checks operations against Formicand’s rules. **Full access** skips those checks.
- Local skills and MCP servers are enabled by default. When you change this setting, Formicand checks the program again in the background. You can keep editing its settings during the check.
- Claude subscribers can turn on **Run under the Formicand name**. It is off by default and unavailable with API key sign-in. Click the info icon for details.

Under **API providers**, search by provider or model, or filter for disabled providers. Open a provider to switch it on or off. Click **Edit** to change the connection and save. Choose **Fetch models** or **Add manually** beside the model list. For long lists, show all models or search directly.

In **Fetch models**, you can search or filter by **Reasoning** or **Images**. **Select all** checks every model in the current results that you haven’t added yet. Click it again to clear those selections. Models you selected outside the current results stay selected and are included when you click **Add models**.

</details>

<details>
<summary>Manage agents, role defaults, skills and MCP</summary>

**Settings → Agent** opens on Maestro. Choose **Manage agents**, then pick a global or project role. The icon on the right identifies its model source. Click the model to choose a model and reasoning effort together. A project override shows the global choice alongside it. Use **Follows global** to restore just the model and effort, then click **Save**. **Follow global for all** clears all project overrides for this role.

A custom agent can follow Executor for write access or Reviewer for read-only access. The field shows the actual model. If the role changes programs, the tools and run permissions update with it. A local program uses its own file and command tools. You can also select `browse_workspace`, `search` and `visit`. Switching back to an API provider restores the tool list with your selections. Read-only rules and explicit tool limits still apply.

You can ask Maestro to list available local programs and models, then create or update an agent. Click the model on the conversation card to change it. Confirm to save the selection shown on the card. Rejecting the proposal or sending feedback leaves the definition unchanged.

Choose **Sign in** if prompted. When a limit is reached, wait for the displayed reset time or choose **Switch model**. Choose **Reselect** if a model has been removed. The conversation shows why an assignment was refused. The sidebar and assignment row use an icon for the model. Select the subagent to [inspect its work](#inspect-a-subagents-work). **Observe** shows the local program and model name at launch.

Without a model assignment, Maestro uses the first model of the first enabled provider. Executor and Reviewer follow Maestro. New sessions prefer the most recent manual selection if it is still available.

Maestro starts with all skills and enabled MCP services. The built-in subagents start with the `domain-modeling`, `codebase-design` and `computer-use` skills and no MCP services. In the workspace, only Maestro can operate the browser and desktop.

Ask Maestro or Queen to add or remove skills and MCP services. Check the source and action in the approval card, and enter secrets in the dedicated fields. After changing skills, MCP, memory, web search settings (including keys) or the project's AGENTS.md, send `/reload` on its own in an existing workspace conversation. The changes take effect on the next turn.

</details>

<details>
<summary>Configuration files, environment variables and networking</summary>

### Configuration file

The desktop-managed backend uses `~/.formicand/model-config.json` by default. A standalone backend uses `FORMICAND_CONFIG` if set. Otherwise it reads the first file it finds, checking `.formicand/config.json` and `config.json` in the launch directory, then `config.json` in the data directory. See [config.example.json](../../config.example.json).

| Use                  | Fields or environment variables                                                               |
| -------------------- | --------------------------------------------------------------------------------------------- |
| Data, tasks and port | `FORMICAND_HOME`, `FORMICAND_WORKSPACE`, `FORMICAND_UI_PORT`                                  |
| Model and key        | `FORMICAND_API_BASE`, `FORMICAND_MODEL`, `FORMICAND_API_KEY`                                  |
| API format           | Set `FORMICAND_MODEL_API` to `openai-completions`, `openai-responses` or `anthropic-messages` |
| Token limits         | `contextWindow`, `mainMaxTokens`, `subagentMaxTokens`                                         |
| Time limits          | `mainIdleTimeoutMs` defaults to 1800000 ms and `commandTimeoutMs` to 1800000 ms               |

The optional `localPrograms` section stores separate settings for `claude`, `codex` and `antigravity`. Set `executablePath` to the absolute path of `claude`, `codex` or `agy`. Both `enabled` and `inheritUserConfig` default to true. Use `hiddenModels` to hide models and `modelEfforts` to select a default reasoning level by model ID. Only Claude supports `formicandEntrypoint`, which defaults to false. Sign in through each program and keep account details and tokens out of this file.

Executor and Reviewer store `local:program#model-id` in `profileId`. Custom agents use `profile`. For built-in subagents, `localTools` controls the three additional tools. Omitting it enables all three and an empty array disables all three. For a custom agent, `tools` lists every allowed tool, including file and command tools. Set `runPermission` to `auto` (automatic handling) or `full` (full access). Project settings inherit each unspecified built-in role field from the global settings. When a role or custom agent omits the permission, it uses the program default, initially `auto`. Maestro, the router and the utility model require an API provider.

Sign in to Claude Code, Codex or Antigravity on the backend computer and check the available models. For example, if Codex lists `gpt-5.4-mini`, set the Executor's `"profileId": "local:codex#gpt-5.4-mini"`. If Claude offers `sonnet`, use `"profileId": "local:claude#sonnet"`. The subagent uses that sign-in and needs no separate API key. Check the program and model in **Observe**. When `formicandEntrypoint` is enabled and a subscription is detected, Claude runs with the Formicand entrypoint.

Antigravity requires `agy` 1.5.1 or later. Run `agy acp --login` in a terminal, then check the program again in Settings. If it lists `gemini-4-neon`, you can use `"profileId": "local:antigravity#gemini-4-neon"`. Each check and each assignment gets a separate temporary directory. Formicand keeps the conversation for rework in the subagent's session directory.

With `inheritUserConfig` off, the project's `AGENTS.md` and `CLAUDE.md` remain accessible, along with skills and MCP servers assigned to the agent. Claude omits automatic attribution and session links from commits and pull requests. Codex disables personal MCP servers, plugins, apps, skills and custom instructions from `config.toml` and removes its standard co-author trailer before committing. Antigravity skips personal skills, MCP servers and global instructions and removes its standard co-author trailer before committing. With inheritance on, each program follows its own attribution settings.

With inheritance on, Codex keeps the names and settings of personal MCP servers. If an assigned server has the same name, Codex uses a session alias for it to keep commands and request headers separate. New assignments and rework respect existing trusted and untrusted project settings and leave the trust entries in `config.toml` unchanged.

When inheritance is off, Codex normally uses a temporary configuration directory with links to the local sign-in file and its lock. In this directory, a broken personal configuration does not block the assignment. Codex treats unreadable trust entries as missing. If you use only the system keychain or the operating system does not allow file symlinks, the subagent automatically uses the original `CODEX_HOME` and disables those personal settings for the session. In that case, Codex stores the session in its local directory. Global `AGENTS.md` or `AGENTS.override.md` instructions, model provider settings and network settings may still apply.

Automatic handling checks protected paths and other checkouts. Codex can access the network and write to the working directory, its Git metadata and the deliverables directory. Formicand answers approval requests automatically. Full access bypasses the sandbox and write checks for roles with editing rights. Use it only for trusted work. The built-in Codex Reviewer can run tests, create caches in its temporary checkout and write to the deliverables directory. It has no editing tools or write access to the original project or shared Git directory. Custom read-only agents remain read-only.

Antigravity ignores personal hooks. Automatic handling checks role permissions, file paths, command working directories and MCP tool visibility. Roles with both `read` and `bash` can list directories, search file contents and find files by name. Web searches and page reads use Formicand’s `search` and `visit` tools when both settings and role permissions allow them. The built-in Reviewer can run commands and generate test files in its review checkout. It cannot use file editing tools. If a denied operation ends the turn without a conclusion, Formicand asks the agent to skip the denied operation and continue in the same session, up to twice in a row. After a quota runs out, you can check again in Settings. Models in other quota pools remain available.

Both modes support guidance and pausing. Claude pauses before the next tool call. Codex and Antigravity interrupt the current turn and continue in the same session on resume. Antigravity waits for the turn and its background work to finish before sending guidance and peer messages one at a time. Codex subagents disable personal notifications and custom hooks and use the reasoning level selected for the assignment. Antigravity shows a notice after 15 seconds of waiting for a model response. When Codex or Antigravity retries, progress shows the reason when known, such as a busy model, a lost connection or a rate limit. Each reason appears once per series of retries. When a program is unavailable, Maestro receives the reason. If you reach a quota, try again after the reset time reported by the program. Rework resumes the original session. After switching programs, start a new assignment and include the key points from the previous one in its brief.

Web search sends your query to all enabled services at once and merges the results. [Exa](https://exa.ai), [Tavily](https://tavily.com), [Firecrawl](https://www.firecrawl.dev), [AnySearch](https://www.anysearch.com) and [Keenable](https://app.keenable.ai/) need no key and are on by default. [DeepSeek](https://api-docs.deepseek.com) needs its own key or the key of a DeepSeek model connection. When a service runs out of free requests for the day, it rests until midnight UTC. If your account runs out of credit, Formicand tries again an hour later. Pages are read on this computer first and handed to Firecrawl or another service only when that fails. Supply keys with `FORMICAND_EXA_API_KEY`, `FORMICAND_TAVILY_API_KEY`, `FORMICAND_FIRECRAWL_API_KEY`, `FORMICAND_ANYSEARCH_API_KEY`, `FORMICAND_KEENABLE_API_KEY` and `FORMICAND_DEEPSEEK_SEARCH_API_KEY`, choose services with `FORMICAND_WEB_SEARCH_SERVICES=exa,tavily`, and set `webSearch.enabled` to `false` or use `FORMICAND_WEB_TOOLS=0` to disable search. The environment variables `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` override `httpProxy`, `httpsProxy` and `noProxy` respectively. Loopback traffic bypasses the proxy.

New work sent by Queen takes this computer's resident slots, three at a time by default. Going on with earlier work, such as an answer, a fix or a merge, takes the continuation slots, two by default. Each kind queues on its own, and work waiting for an answer holds no slot. Set the numbers with `"mainCapacity": { "resident": 2, "continuation": 1 }`, up to 32 for each pool; with `continuation` at 0 both share the resident slots. Other external Maestro sessions stay disabled until it is set and share the same slots.

</details>

## Updates and data

### Update

Go to **Settings → General → About** to check for updates or adjust automatic checks and downloads. macOS release builds, installed Windows builds and Linux AppImages can update from GitHub Releases, including prereleases. On macOS, run the copy in Applications. Wait for tasks to finish before restarting. Update Queen separately in **Settings → Queen → Version**.

### Change where Windows installs it

When installing for the first time, click **Change** in the lower left of the setup window and pick a folder. If it is already installed, run the installer again, click **Change**, pick the new folder, then click **Move**. Settings, conversations and projects are not affected. Shortcuts point to the new place, and later updates install there. The combined installer moves Formicand and Queen together if both are installed.

Pick a folder on a local hard drive that does not need an administrator. Network locations, USB drives, `Program Files` and folders synced by OneDrive cannot be used, and the window says why. If a move does not finish, the app stays where it was. This moves only the program: your [data](#data-and-backup) stays in place. To move that, see [Change where your data is stored](#change-where-your-data-is-stored).

### Data and backup

Installing over an existing copy normally reuses its data. Before upgrading or moving computers, finish active tasks, stop processes writing to the data and back up each location. Include any custom directories and external databases.

| Contents                                                             | Default location                        |
| -------------------------------------------------------------------- | --------------------------------------- |
| Workspace settings, conversations, attachments, memory and worktrees | `~/.formicand/`                         |
| Queen conversations, devices, memory and settings                    | `~/.formicand-agent/` on the Queen host |
| Source code and project files                                        | The folder you selected or cloned into  |

The main app stores model and search keys in plaintext in `credentials.json` on the backend computer. File permissions restrict access. Protect your backups accordingly. You may need to re-enter keys held in the operating system’s credential store on a new computer.

For multi-computer setups, update Queen and Formicand on each computer. If you installed an early test build with the same version number, install the newer build manually. See the [beta.2 upgrade notes](../releases/0.1.0-beta.2.md#升级前) for older reviews (Chinese).

<details>
<summary>Free up space</summary>

**Settings → Storage** shows how much space your data takes and lists each conversation's work files by size. Work files are what Agents downloaded, installed or generated while working. **Clear** checks them first and asks you to confirm. Deleted files cannot be restored.

- Messages, run records, attachments and delivered files stay. Links in messages that point straight to work files stop working, and continuing the work may download some files again.
- You are warned if a code checkout among them has unsaved changes. Your project folder and its branches are not touched.
- Conversations that are running, queued or have background work cannot be cleared. Formicand never deletes these files on its own.

</details>

### Change where your data is stored

Wait for tasks to finish, go to **Settings → Storage**, click **Change** next to **Data location** and pick a folder. Confirm with **Move and reopen**. Formicand closes, shows the progress of the move and opens again by itself. The data goes in a `Formicand` folder in the place you picked, or straight into the folder you picked if it is empty. If you pick a whole disk, a `Formicand` folder is always created.

- Use an internal disk or an external hard drive. Network drives, USB sticks, folders synced by iCloud, OneDrive and the like, and disks without enough room cannot be used, and the page says why.
- An external drive has to be formatted as APFS or Mac OS Extended on a Mac, NTFS on Windows, or a format such as ext4 on Linux. Many drives are sold as exFAT, which does not work.
- If the power fails, something goes wrong or you stop the move, your data stays in its current location. The old copy is deleted only after Formicand has opened the new one. If it says the move has not finished, connect both disks and click **Retry**.
- A link to the new location stays in the old one. Do not delete it: Formicand finds your data through it.
- If your data is on an external drive that is not connected, Formicand says it cannot find the disk. Connect it and click **Retry**. The backend may still be running after you close the window, so wait for tasks to finish and eject the drive before unplugging it. Do not pull it out while the system says it is in use.

This moves only `~/.formicand/`, not your project folders or Queen's data. You can only do it on the computer that holds the data.

<details>
<summary>Archive or delete a project</summary>

Archiving hides the project and its conversations. Add the original folder again to restore them. Restore individually archived conversations in **Settings → Archived conversations**.

**Deleting a project permanently removes its conversations, requirement records, development worktrees and project memory.** Files in the original project folder stay in place. If a conversation or project still has undelivered drafts, you are asked first. Once you confirm, they are deleted and cannot be restored. To keep them, have Maestro deliver them first, or archive instead of deleting.

</details>

### Project data

Formicand stores project, requirement, review and merge records in `~/.formicand/runtime/project-data.sqlite` by default. Several computers can share one ledger by connecting to a shared backend. Task files, conversation contents and worktrees stay on the computer that runs the task. See the [data layout](../development.md#数据布局) (Chinese).

When you add a folder again, Formicand reuses the original project ID if it can verify ownership. If the folder is still linked to a project in another workspace, the dialog shows its name. Choose **Restore project** to reconnect its ledger, or choose another folder for a separate project. Existing conversation files stay in their original workspace.

<details>
<summary>Shared project data, backup and restore from a source checkout</summary>

To share project records across backends, configure `url` and `token` under `projectData.authority`. Run backups and restores on the backend that owns the data.

The following command backs up the project ledger only. In a built Formicand checkout, use the target backend’s startup configuration. Run `npm run data -- paths` to confirm the configuration and directories, then choose an unused backup filename.

```sh
npm run data -- backup --to ~/backups/project-data.json
```

**Restoring replaces the ledger for all projects in the target database. Changes made since the snapshot will be lost.** Check the snapshot and schema version. Stop all backends writing to that database and take a separate backup of its current state before running the restore.

```sh
npm run data -- restore --from ~/backups/project-data.json
```

**Moving from PostgreSQL to SQLite.** PostgreSQL is no longer supported from 0.2.0. If the configuration still selects it, the backend does not start and the original database is left unchanged.

1. Keep the original configuration and run the backup command above in a 0.1.0 checkout. The desktop app’s configuration file is `~/.formicand/model-config.json`. Point the `FORMICAND_CONFIG` environment variable to it before both backup and restore. The backup came from the right database only if the output shows `engine` as `postgres`.
2. Remove `engine` and `postgres` from `projectData` in the configuration file. If you selected it with environment variables, unset `FORMICAND_PROJECT_DATA_ENGINE` and `FORMICAND_PROJECT_DATA_URL`.
3. Run the restore command above in a 0.2.0 checkout, start Formicand and check your projects and requirements. Keep the original database until you have confirmed them.

</details>

## Built-in capabilities

Maestro can read and edit files, run commands, inspect and crop images, search conversation history, use personal and project memory, and load tools on demand. Subagents run in separate processes and can ask Maestro or one another questions.

- **Browser.** Both Formicand and Queen include Chromium for isolated sessions. If a click inside an embedded page has an uncertain outcome, the Agent looks at the page again before continuing. To work in a signed-in Chrome or Edge profile on macOS or Windows, install the [Formicand extension](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif). Ordinary actions use a background copy under your account. Sending a message or deleting data takes effect on the site.
- **[Browser side panel](#browser-side-panel).** Discuss pages and passages, check citations and continue the same conversation on the desktop.
- **Text models** can use semantic controls in windows and web pages. Screenshots and coordinate actions require image input.
- **Desktop.** Maestro can operate selected windows on macOS 14+ and Windows 10 (build 19041+) or 11 x64. The Linux desktop app includes isolated browsing. Queen can also operate Linux windows with [additional setup](#install-queen-with-a-command).

<details>
<summary>Reading the original tab, finding records and multi-step interactions</summary>

- **Reading the original tab.** With a compatible extension, Formicand can read visible main-frame text, a selection or a named ordinary draft field in place. No per-tab confirmation is needed after connection. This read leaves the tab untouched. A URL copy does not include unsaved edits. Results may reach the configured model and session records. See the [extension privacy policy](../browser-extension-privacy.md#english).
- **Finding records.** A compatible extension can search a working tab by row heading or by a named column, such as order number `00120`, and read the selected row’s text and controls. Lists and details page independently. Virtual lists cover only rendered records.
- **Multi-step interactions.** Maestro can fill several fields, read a named text field or single-select dropdown in the working tab and wait for the next control by full or partial name in a single script. Compatible extensions can wake a pending check when the working page changes. If a filtered view omitted a neighboring control, the script looks again once within the same scope. If the page still shows the old text or the button becomes disabled after a click, the script can refresh the observation once without clicking again.

</details>

The [built-in capabilities guide](README.md#built-in-capabilities) covers [browsers](README.md#browser), [native windows and permissions](README.md#native-windows), [QuickJS scripts](README.md#cua-scripts) and [recovery after interruption](README.md#resuming-after-an-interruption).

## Privacy

Formicand collects no telemetry. Apart from the requests listed below, the program sends information to other networked systems only when the user or the person installing or operating it explicitly asks it to.

- Your model provider receives the conversation, attachments or tool results needed for the task. Search, web visits and link previews can contact search services and destination sites, including requests for page titles and icons.
- Messages and selected attachments sent to a remote Queen go to her host. When you switch to a project on another computer, your messages and uploaded attachments go to that computer. See the [privacy policy for the browser extension](../browser-extension-privacy.md).
- Installed builds check for and download updates from GitHub Releases. The backend refreshes model information from [models.dev](https://models.dev) at most once a day.
- On Linux, Electron’s spell checker downloads dictionaries from Google. Windows and macOS use the system spell checker.
