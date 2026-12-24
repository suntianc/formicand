<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.webp">
    <img src="docs/assets/readme-hero-light.webp" width="100%" alt="Formicand · Intelligence in concert.">
  </picture>
</p>

<h1 align="center">One AI workspace, many computers</h1>

<p align="center">
  Choose your model and write, test and review code with Maestro.<br>
  Ask Queen to <a href="docs/en/guide.md#send-work-to-a-computer-or-switch-to-it">assign tasks</a>, then <a href="docs/en/guide.md#track-work-across-computers">track progress</a> across computers.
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
  <a href="docs/en/guide.md">User guide</a> ·
  <a href="docs/en/README.md">Docs</a>&nbsp;·&nbsp;<a href="README.zh-CN.md">中文</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/workspace-en-dark.webp">
    <img src="docs/assets/screenshots/workspace-en-light.webp" width="100%" alt="Maestro explains offline search in the Atlas project on a MacBook Pro. The panel shows the independent review, completion criteria, changed files and benchmark report.">
  </picture>
</p>

<p align="center"><sub>Screenshots use sample projects and illustrative measurements.</sub></p>

<p align="center">
  <a href="docs/en/guide.md#from-a-draft-to-delivery"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-delivery-en-dark.webp"><img src="docs/assets/readme/card-delivery-en-light.webp" width="408" alt="From a draft to delivery. Try a change, inspect the diff and get a review in one conversation."></picture></a>
  <a href="docs/en/guide.md#file-preview"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-files-en-dark.webp"><img src="docs/assets/readme/card-files-en-light.webp" width="408" alt="Read files as you chat. Open reports and code on the right. Keep asking on the left."></picture></a>
  <a href="docs/en/guide.md#send-work-to-a-computer-or-switch-to-it"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-computers-en-dark.webp"><img src="docs/assets/readme/card-computers-en-light.webp" width="408" alt="Work across computers. Ask Queen to send a task to another computer, or switch to it."></picture></a>
  <a href="docs/en/guide.md#browser-side-panel"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/card-browser-en-dark.webp"><img src="docs/assets/readme/card-browser-en-light.webp" width="408" alt="Ask about web pages. Ask about several pages, then follow citations to the source."></picture></a>
</p>

## Getting started

### Install

Download the installer from [GitHub Releases](https://github.com/suntianc/formicand/releases). **For local projects, all you need is Formicand.**

| Platform                   | Installation                                                           |
| -------------------------- | ---------------------------------------------------------------------- |
| macOS 14+ · Apple Silicon  | Open the DMG and drag `Formicand.app` to Applications.                 |
| Windows 10 / 11 · x64      | Run the installer ending in `-win-x64-setup.exe`.                      |
| Linux · x64 (experimental) | Put the AppImage in a writable folder, mark it executable and open it. |

<details>
<summary>Prompts on first launch</summary>

- **macOS** beta builds use the project's own signing certificate and lack Apple notarization. If macOS blocks the app, verify the source and app name, then follow [Apple's instructions](https://support.apple.com/en-us/102445) in System Settings → Privacy & Security.
- **Windows** beta builds are unsigned. If SmartScreen shows “Unknown publisher,” verify the source and checksum against the release page. Closing the window minimizes the app to the system tray. Click the icon to restore it or right-click to quit.

</details>

### First steps

1. **Connect a model.** Go to **Settings → Models → Add provider**, enter an API key and pick a model that supports streaming and tool calls. **Check** sends one real request. You’re ready when you see “Connection OK · tool calls work.” [Detailed steps](docs/en/guide.md#connect-a-model)
2. **Add a project.** Select `+` next to **Project** in the sidebar, then choose a local folder or clone a Git repository. Project agents and skills can run scripts, so check their source before granting trust.
3. **Start a session.** Select `+` next to the project name and send Maestro this message.

> Look through the project root. Find the entry points and startup commands, and show me how you identified them. Leave the files unchanged.

## Formicand Queen

Queen is a personal assistant that runs on one of your computers. Connect the others to her and pick up the same conversation anywhere, or ask her to send a task to another computer.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/queen-en-dark.webp">
    <img src="docs/assets/screenshots/queen-en-light.webp" width="100%" alt="Queen plots both Atlas search methods with a slider for the alert threshold. The Activity panel shows jobs on two computers and a question waiting for an answer.">
  </picture>
</p>

[Install and connect Queen](docs/en/guide.md#install-queen) · [Send work or switch computers](docs/en/guide.md#send-work-to-a-computer-or-switch-to-it) · [Install on a server without a desktop](docs/en/guide.md#install-on-a-server-without-a-desktop)

## User guide

- **Everyday use** — [From a draft to delivery](docs/en/guide.md#from-a-draft-to-delivery) · [File preview](docs/en/guide.md#file-preview) · [Browser side panel](docs/en/guide.md#browser-side-panel) · [Meet the team](docs/en/guide.md#meet-the-team)
- **Settings** — [Models and roles](docs/en/guide.md#models-and-roles) · [Browser and desktop control](docs/en/guide.md#built-in-capabilities) · [Configuration files and variables](docs/en/guide.md#configuration)
- **Data** — [Updates](docs/en/guide.md#update) · [Backup](docs/en/guide.md#data-and-backup) · [Privacy](docs/en/guide.md#privacy)

You can also ask Maestro how to use Formicand, for example, “Where can I see what changed?” If something goes wrong, [report an issue](https://github.com/suntianc/formicand/issues/new/choose).

## Development

Install Node.js 22.19.0 or later, npm and Git.

```sh
git clone https://github.com/suntianc/formicand.git
cd formicand
npm ci
npm run desktop
```

[Developer guide](AGENTS.en.md) · [Contributing](CONTRIBUTING.en.md) · [Architecture](docs/development.md#架构) · [Testing](docs/testing.md) · [Packaging and releases](docs/development.md#打包和发布) (last three in Chinese)

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

The Windows signing process covers the installer and `Formicand.exe`. The release page identifies unsigned beta builds. macOS release builds use the project’s own certificate. [GitHub Actions](.github/workflows/release-mac.yml) builds the packages from this repository.

[suntianc](https://github.com/suntianc) serves as committer, reviewer and signing approver. A committer makes or reviews every change, including changes to build scripts and workflows. Before signing, the approver checks that the build came from the tagged source.

Formicand collects no telemetry. Apart from the requests listed under [Privacy](docs/en/guide.md#privacy), the program sends information to other networked systems only when the user or the person installing or operating it explicitly asks it to.

## Credits and license

Formicand started as a fork of [RUC-NLPIR/CoworkOS](https://github.com/RUC-NLPIR/CoworkOS). Thanks to the original contributors. Formicand’s own code is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for other licenses and exceptions.
