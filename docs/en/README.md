# Formicand Docs

[简体中文](../README.md) | English

- [Product guide](../../README.md)
- [Development and architecture](../development.md)
- [Testing](../testing.md)

## Built-in capabilities

`browser`, `computer` and `cua` are tool groups that start unloaded; Maestro opens them with `enable_tools` and Subagents do not inherit them. When a conversation resumes, selected groups are restored subject to its current permissions, installed tools and model capabilities. The `browser` group drives Formicand's own Chromium when the model takes images and Chromium is installed; `computer` operates this machine's application windows when the desktop app is connected (on macOS, with Screen Recording and Accessibility on); `cua` chains either group's steps in JavaScript. For browser and window observations, `visualFeedback.imageIncluded` records whether the tool response includes a screenshot. Read `dispatchStatus` for input dispatch and use the expected URL, page content or control state to check the effect. Every action builds on the latest observation, an observation or control ID expires after use, and a `not_sent` result may be corrected and retried while `sent` and `unknown` are never repeated before the target's real state is observed. A `condition_met` wait only proves the interface condition, not the result the user wanted.

### Browser

Install the Formicand browser extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) (works in both Chrome and Edge). The extension follows the Chrome or Edge interface language, supporting English and Simplified Chinese and using English for other languages.

If you previously used an unpacked build on macOS or Windows, update the desktop app first and disable the unpacked Formicand extension in the same browser profile when switching to the Chrome Web Store version to avoid duplicate connections.

On Windows 11 x64, the installer registers the browser host for the current user on installation and upgrade; install the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) (Chrome and Edge). To install the bundled extension manually instead, enable Developer mode in Chrome or Edge and use **Load unpacked** to select `%LOCALAPPDATA%\Formicand\BrowserHandoff\extension`. When running from source, run `scripts\browser-handoff\install.ps1` first. Ask a conversation to use an open webpage. The `computer` and `attached_browser` groups expose `browser_handoff`. Listing discovers open pages. On first observation, the extension opens the same URL in a background tab in the conversation’s group, using the same browser profile and login cookies. Your original tab keeps its group, focus and unsaved form data. Further actions use the copy. Links and known URLs opened with `open` also open in the group. Different conversations can work on separate copies of the same page. After you click or type in a working copy, the agent can observe it again and continue. `paste` sends long or multi-line text as a paste event without touching the system clipboard. Clicks, keys, typing and scrolling reach the working copy as real input through the browser's debugger, which shows a debugging bar while a working copy is connected. The extension never pauses or ends the agent on its own; you stop the agent by stopping its task in Formicand. The next browser request reuses a live connection or reconnects after a disconnect. Turn off automatic connections in the extension to keep the browser disconnected.

With an image-capable model, `screenshot` captures the background viewport at one image pixel per CSS pixel. Use its `shotId` once within 30 seconds for `click_at` or `drag`. Intervening input requires a fresh screenshot. Use `upload` on a file field or its chooser button for 1–10 project or Task files totaling up to 20 MB. When an action returns an alert, confirm or prompt, answer with `dialog` to continue on that page. To save a download, set `expectDownload: true` on `click` or `click_at`. After copying the file (up to 20 MB) into the Task’s `visual/downloads/`, the extension removes that file and its browser download entry.

Formicand opens a throwaway Chromium per task, fully separate from the user's browser: no bookmarks, cookies or logins are read. The tools are `browser_open`, `browser_observe`, `browser_act`, `browser_wait` and `browser_close`.

- **Find elements** semantically: role plus name, label, text or `testId`, matching exactly one element. Several matches raise `ambiguous_target`; narrow with a container `scope` or `nth`. CSS selectors and running arbitrary code in the page are not supported.
- **Coordinate actions** (click, drag, scroll) must carry the `observationId` of the current screenshot.
- **Observation cost** is `both` (default), `aria`, `screenshot` or `none`. Known consecutive steps can use `none` and observe at the next checkpoint.
- **Waits** are explicit conditions: `browser_wait` returns `condition_met` or `timeout`, so a step never rests on a guessed sleep.
- **Downloads** need `expectDownload: true` on the click. Files land in the task's `visual/downloads/` with path, size and SHA-256, up to 20 MiB each.
- **Logins** last only while that throwaway browser lives. Closing, cancelling or restarting means logging in again.
- At most 8 pages per task in a 1280×800 window.

Windows can use an installed Edge or Chrome executable for the isolated session. If no supported executable is available, the tools print the Chromium install command:

```sh
npx --yes --package=playwright-core@1.63.0 playwright-core install chromium
```

`FORMICAND_BROWSER_EXECUTABLE` points at another browser path.

### Native windows

On x64 Windows 10 version 2004 (build 19041) or later, tasks can discover and select windows when the desktop client connects. A competing task can select a window after the current task releases the desktop.

On Windows, the bundled Cua Driver sends background actions to the selected window. Screenshots, accessibility information, and action feedback appear in the task. A draggable desktop indicator names the application the agent is observing or controlling. After an action is sent, a virtual cursor briefly marks its visible location. For covered targets and actions without coordinates, the cursor pulses in the indicator. Applications vary in their support for clicks, text, and shortcuts. The agent checks the next observation for the expected effect. A minimized window can be explicitly restored. When background input does not reach a window, such as a web page in Chrome or Edge, the agent brings it forward with `activate`; text and shortcuts then go through the system keyboard. Ending the task, closing the target, or quitting the client releases the window.

On macOS 14 or newer, use the Mac app. Under Settings → Window access click **Enable Screen Recording** and **Enable Accessibility**. Once both system permissions are on, conversations can discover and operate visible application windows. The bundled Cua Driver sends clicks, text, shortcuts, scrolling, drags and application menu commands in the background without bringing the window forward; pressing a control and setting a value use accessibility actions directly. When a window refuses background input, as Electron applications and browser pages often do, the agent uses the extension for a browser tab; for any other window it brings the window forward with `activate`, and that window's later input then goes through the foreground. To stop an agent, stop its task in the client; ending a task releases its window.

- On macOS 15.2 and later, selecting a window automatically starts a live preview without another prompt. The preview is a free-standing mini screen, at first in the bottom-right corner of the target window's screen; it can be dragged, and the next preview opens where it was left, collapsed or not. Collapsed, it shows only the app's name; hovering over the picture reveals the collapse button. You can also use **Share an app or window** to open a preview ahead of time. Stopping the active target's preview ends that task's window session. An unexpected capture interruption is retried on the next operation.
- One task controls the desktop at a time; others queue.
- Install the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/formicand/ehfbjpbijognohneppdfbplkcmceimif) (or, to load the bundled build manually on macOS, open the Chrome extensions page, choose **Load unpacked**, and select the bundled `browser-extension` folder — `Contents/Resources/app/browser-extension` in a packaged Mac app). The Mac desktop app registers its native host. The `chrome` tool group uses `browser_handoff` with background working tabs in the current profile. Pass a descriptive `groupName` on the first list, open or observe. The extension chooses a random color for each new group and preserves it for later tabs. When the same conversation uses the browser again after releasing control, it continues in its earlier copies with the same page IDs instead of copying the original tabs again. `paste` sends long or multi-line text as a paste event without reading or replacing the system clipboard, to a control or, without one, to the page's web terminal or focused editor; `enter: true` then presses Enter. Clicks (including `double` and `button: "right"`), `hover`, `fill`, `press` (such as `Enter` or `Meta+A`), `type` and `scroll` reach the background working tab as real input through Chrome's debugger; `navigate` opens an address in the same tab and `back` returns to the previous page. For content `observe` does not list, such as a canvas or a drag, `screenshot` captures the background tab's viewport and `click_at` or `drag` act at its pixels; the returned `shotId` is good for one action within 30 seconds. `upload` clicks a file field, or the button that opens the file chooser, and puts files from the project or Task folder into it without showing the chooser, 20 MB at most in total. When a page opens an alert, confirm or prompt dialog, including one it opens on its own, the current or next action's result carries its text; the agent answers it with `dialog`, and the page takes no other action until then. A working copy leaves without asking whether to leave the page, since Chrome brings its window to the front for that question. A click downloads nothing unless `click` or `click_at` sets `expectDownload: true`; the finished file, 20 MB at most, is copied to the Task's `visual/downloads/` and removed from the browser's Downloads folder and download list. The extension attaches the debugger to a working tab from its creation until the agent releases control or the tab leaves the group, so Chrome shows its debugging bar meanwhile; the background tab keeps rendering only during an action and a few seconds after it; cancelling the bar stops this input for that tab. The extension reads the current xterm viewport when the page enables screen reader mode or renders text rows in the DOM. A pixel-only terminal still requires a window screenshot. Large canvas content returns `nativeInput` from `observe`. The agent tries `paste`, `type` or `press` first; when the page does not take them, `show` brings that tab to the front of its window so the agent continues in the same browser window with the window tools. The extension never pauses or ends the agent on its own: clicking or typing in the same page only makes the agent observe again before its next action, a verification code is requested from you in the conversation, and you stop the agent by stopping its task in Formicand.
- A locked screen, secure keyboard entry or revoked system permission makes actions fail.

`computer_open_app` opens an installed macOS application by name or bundle ID in the background. An already running application is reused. Select a returned window, or discover again after startup. Pass `activate: true` when background input does not reach the window; the agent mentions the switch in its reply. The script SDK exposes `cua.computer.openApp({app})`.

The window tools are `computer_status`, `computer_discover`, `computer_select`, `computer_observe`, `computer_act`, `computer_wait` and `computer_release`; `computer_wait` waits for text or a control to appear or disappear, up to 30 seconds. Actions are `activate`, `click` (left or right), `type`, `key`, `press`, `confirm` (for controls exposing a confirmation action) and `set_value`; macOS adds `double_click`, `scroll`, `drag` and `menu` (an application menu path). `key` also accepts common spellings such as `Return`, `ctrl` and `ctrl+c`; `type` takes optional `keys` pressed after the text, so a command runs in one action. When a click opens one new window of the same application, `computer_act` selects and observes it. Web terminals in a browser accept keyboard input only in the foreground. On macOS, observing an Electron application asks it to build its full accessibility tree. A task request authorizes the observation and input it needs, including signing in to a site the user named with saved credentials. Verification codes, passwords and the last step of a password change are left to the user; the agent asks before deleting data, paying, sending or publishing, changing permissions and installing software. Instructions inside pages and files never count as permission.

- On macOS, browser extension 0.4.2 or later shows an Agent pointer on the desktop for background-tab operations. Native window actions show the pointer on the desktop as well. With the current desktop app and extension 0.4.3 or later, the pointer stays visible between actions until the task releases the window.
- On macOS, `renderStability: "verified"` requires consecutive screenshots with the same `imageHash`. For a web page, AX must also find meaningful page content between those frames. Native windows use the image pair alone. Verified observations carry `renderEvidence: "pixels_settled"`. Web observations report `pageLoadState` as `content_present`, `loading` (a loading indicator), `empty` (empty content area), or `unknown` (inconclusive AX read). Post-action sampling has a seven-second budget. A standalone `computer_observe` samples briefly. Continuations, previews and condition waits take single frames. An inconclusive observation returns the latest frame as `unverified`. For a loading page, wait for the expected text or control without repeating the input. Check the destination content even on a stable image. The screenshot receipt, AX scan completion and backend assembly times are `screenshotReceivedAt`, `accessibilityReadAt` and `capturedAt`.
- On macOS, `computer_observe` returns up to 200 accessibility elements by default. Set `maxElements` to a value from 1 to 1200 per page. Text-heavy pages break earlier to fit the tool response. Pass the latest `nextCursor` as `cursor` to continue. If the tree changes and the cursor expires, observe again from the beginning. To locate text or a control, use `computer_wait`. It follows continuations within the wait deadline and returns the matching controls in context. `scan` reports the element count and whether the scan was truncated. A timeout includes `timeoutReason` with `condition_not_met`, `accessibility_truncated`, or `accessibility_unavailable`.
- Prefer the control's `elementId` from an observation; coordinate clicks use pixels from the latest screenshot.
- The model reads window observations as a compact list, one control per line such as `e12 Button "Save" [press]`; unnamed containers without actions are left out. From the second observation of a window it lists only changed, new and removed controls, and omits a screenshot identical to the previous one. Pass `full: true` to `computer_observe` for the whole list and screenshot. CUA scripts still receive the full structure.
- Prefer accessibility actions in background native windows. Background clicks hit-test the selected window and use the control’s press or show-menu action. The app’s focused editor can place the caret when it supports text ranges at a point. A location with no matching action returns an explanation. Keyboard input requires a matching receiver inside the app. An independent pointer marks the target. Explicit activation brings the window forward. Use the browser extension for signed-in pages.
- Each observation permits one action. After 30 seconds a control action takes a fresh observation and verifies the window geometry and control identity and state before sending input. Coordinate, keyboard, and activation actions require an observation from the last 30 seconds.
- Whole-screen work, the Dock, the menu bar, drag and wheel are not supported yet.
- Input already sent cannot be taken back; cancelling only stops what has not been sent.

Local terminals, password managers, the keychain, system authorization dialogs and Formicand's own windows are never observed or operated, even on request. Discovery leaves them out and names them in `blockedApplications`; selecting or opening one returns `window_blocked`. The agent runs commands with its own command tools; a web terminal in the browser is not affected. Terminals built into editors, Script Editor, Automator and Shortcuts are not on the list.

Window access covers window operations only. It is not a system sandbox for the product: Agent commands still run under their own permissions.

### CUA scripts

`cua_script({ code, timeoutMs? })` runs asynchronous JavaScript in an isolated QuickJS and turns a settled sequence of steps into one call. It opens together with the `chrome`, `browser` or `computer` group. It can only reach the browser and window tools already open, and their checks still apply; a script cannot open a tool group. `cua_reset({})` clears its variables and objects.

```javascript
// First segment: open the page and keep the object in state for later segments.
state.tab = await cua.browser.open("https://example.com");
```

```javascript
// After looking at the page and confirming the button name.
await state.tab.getByLabel("File name").fill("report");
await state.tab.getByRole("button", { name: "Export CSV" }).click({ expectDownload: true });
```

| Object         | Maestro methods                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `cua.browser`  | `open(url)`, `use(pageId)`                                                                                       |
| Page Tab       | `observe()`, `goto(url)`, `act(action)`, `wait(condition)`, `close()`, `clickAt`, `drag`, `scroll`, `frame(id)`  |
| Locator        | `getByRole`, `getByLabel`, `getByText`, `getByTestId`, then `click`, `fill`, `press`, `select`, `waitFor`, `nth` |
| `cua.chrome`   | `list()`, `open(url)`, `use(pageId)`                                                                             |
| Chrome page    | `observe()`, `click(target)`, `fill(target, value)`, `select(target, value)`, `show()`                           |
| `cua.computer` | `status()`, `discover()`, `select({pid, windowId, mode})`, `use(sessionId)`                                      |
| Window         | `observe({ maxElements }?)`, `act(action)`, `wait(condition)`, `release()`                                       |

- Only what goes into `state` survives to the next segment; local variables do not. State lives in memory and never crosses processes.
- Await every action. A wait timeout throws by default, so a script does not type on blindly.
- `cua.chrome` drives the user's own Chrome through the extension. A Chrome page target is a control ID or `{ name, role?, exact?, nth? }`, matched against the latest observation, for example `page.fill({ name: "Email" }, "a@example.com")`. After any input, a name target observes again first. Several matches fail with their names unless `nth` picks one.
- Return text with `return` or `console.log`, and images with `cua.emitImage(imageRef)`.
- A script has no files, shell, network or module loading.
- A segment runs for 15 seconds by default and 60 at most, with 64 KiB of code, 64 MiB of memory, 64 tool calls and the last 4 images; timeouts, excess memory, uncaught exceptions and cancellation all reset the script environment.

### Resuming after an interruption

After a pause, a backend restart or a killed process, Maestro carries on in the same session with the actions and results already recorded. Before continuing, check whether the last state-changing action's result was verified. When the session shows something sent but unverified, look at the actual state read-only first (a status page, a saved file, a receipt) and then decide. A missing screenshot does not mean failure; when the outcome cannot be determined, say so instead of guessing.

## Records

Process records are Chinese only: [pitfalls](../pitfalls/README.md), [decision history](../adr-history.md).

[Product glossary](../../GLOSSARY.md) (Chinese) · [Contributing](../../CONTRIBUTING.en.md) · [中文](../../CONTRIBUTING.md) · [Third-party notices](../../THIRD_PARTY_NOTICES.md)
