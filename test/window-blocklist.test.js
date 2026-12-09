import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedApplicationReason, blockedWindowReason } from "../dist/src/kit/computer/window-blocklist.js";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";

const terminal = {
  pid: 11,
  windowId: 1,
  bundleId: "com.apple.Terminal",
  application: "Terminal",
  title: "zsh"
};
const editor = {
  pid: 12,
  windowId: 2,
  bundleId: "com.example.editor",
  application: "Editor",
  title: "Notes"
};
const formicand = {
  pid: 13,
  windowId: 3,
  bundleId: "io.github.suntianc.formicand.dev.runtime.abc",
  application: "Formicand Dev",
  title: "Formicand"
};

test("local terminals, secret stores, authorization dialogs and Formicand are off limits on both platforms", () => {
  for (const window of [
    terminal,
    formicand,
    { bundleId: "io.github.suntianc.formicand", application: "Formicand" },
    { bundleId: "com.1password.1password", application: "1Password" },
    { bundleId: "com.apple.keychainaccess", application: "Keychain Access" },
    { bundleId: "com.apple.SecurityAgent", application: "SecurityAgent" },
    { bundleId: "win:1:2:3:CASCADIA_HOSTING_WINDOW_CLASS", application: "WindowsTerminal.exe" },
    { bundleId: "win:1:2:3:ConsoleWindowClass", application: "pwsh.exe" },
    { bundleId: "win:1:2:3:Credential Dialog Xaml Host", application: "CredentialUIBroker.exe" },
    // A console window reports the program running in it, so its class decides.
    { bundleId: "win:1:2:3:ConsoleWindowClass", application: "wsl.exe" },
    { bundleId: "win:1:2:3:ConsoleWindowClass", application: "ssh.exe" },
    { bundleId: "win:1:2:3:mintty", application: "bash.exe" },
    // The personal Agent's own windows, which may come from programs outside an app bundle.
    { bundleId: "", application: "formicand-agent-menu" },
    { bundleId: "win:1:2:3:x", application: "formicand-agent-menu.exe" },
    { bundleId: "io.github.suntianc.formicand.agent", application: "Formicand Agent" },
    // Linux: the app ID, its last segment, a terminal the backend recognised, Formicand by prefix,
    // and terminals the list misses by name.
    { bundleId: "linux:org.gnome.ptyxis", application: "org.gnome.Ptyxis" },
    { bundleId: "linux:com.example.keepassxc", application: "com.example.KeePassXC" },
    { bundleId: "linux-terminal:com.example.shell", application: "com.example.shell" },
    { bundleId: "linux:formicand-agent", application: "formicand-agent" },
    { bundleId: "linux:st", application: "st" },
    { bundleId: "linux:mate-terminal", application: "mate-terminal" },
    { bundleId: "linux:io.elementary.terminal", application: "io.elementary.terminal" },
    { bundleId: "linux:org.gnome.seahorse.application", application: "org.gnome.seahorse.Application" }
  ])
    assert.ok(blockedWindowReason(window), JSON.stringify(window));
  for (const window of [
    editor,
    // A browser stays usable: web terminals follow the browser rules.
    { bundleId: "com.google.Chrome", application: "Google Chrome" },
    { bundleId: "win:1:2:3:Chrome_WidgetWin_1", application: "chrome.exe" },
    { bundleId: "io.github.suntianc.formicandish", application: "Other" },
    { bundleId: "win:1:2:3:x", application: "constructor" },
    { bundleId: "linux:org.gnome.texteditor", application: "org.gnome.TextEditor" },
    { bundleId: "linux:firefox", application: "firefox" }
  ])
    assert.equal(blockedWindowReason(window), undefined, JSON.stringify(window));
  assert.equal(blockedWindowReason(terminal), "本机终端");
  for (const name of [
    "Terminal",
    "Terminal.app",
    "终端",
    "com.apple.Terminal",
    "iTerm",
    "powershell.exe",
    "Keychain Access",
    "1Password",
    "1Password 7.app"
  ])
    assert.ok(blockedApplicationReason(name), name);
  for (const name of ["TextEdit", "Google Chrome", "toString", "__proto__"])
    assert.equal(blockedApplicationReason(name), undefined, name);
});

test("discovery hides blocked windows and selecting or opening them never reaches the driver", async () => {
  const effects = [];
  const computer = new ComputerUse({
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: [terminal, editor, formicand]
    }),
    observe: async () => {
      throw new Error("unexpected observation");
    },
    act: async () => {
      throw new Error("unexpected input");
    },
    prepare: async (target) => effects.push(["prepare", target.application]),
    openApp: async (app) => {
      effects.push(["open", app]);
      return {
        pid: 14,
        application: "iTerm2",
        bundleId: "com.googlecode.iterm2",
        alreadyRunning: false,
        windows: [],
        dispatchStatus: "sent"
      };
    }
  });
  computer.connect(true);
  const found = await computer.discover("task");
  assert.deepEqual(
    found.windows.map((window) => window.application),
    ["Editor"]
  );
  assert.deepEqual(found.blockedApplications, [
    { application: "Terminal", reason: "本机终端" },
    { application: "Formicand Dev", reason: "Formicand 自身" }
  ]);
  for (const mode of ["observe", "control"])
    await assert.rejects(computer.select("task", terminal.pid, terminal.windowId, mode), {
      errorCode: "window_blocked",
      dispatchStatus: "not_sent",
      message: /本机终端.*命令工具/
    });
  await assert.rejects(computer.select("task", formicand.pid, formicand.windowId, "observe"), {
    errorCode: "window_blocked"
  });
  assert.throws(() => computer.openApp("task", "Terminal"), { errorCode: "window_blocked" });
  // A name the list does not know is checked again by the identity of what launched.
  await assert.rejects(computer.openApp("task", "Some Shell"), {
    errorCode: "window_blocked",
    dispatchStatus: "sent",
    requiresObservation: false
  });
  assert.deepEqual(effects, [["open", "Some Shell"]]);
  await computer.select("task", editor.pid, editor.windowId, "observe");
  assert.deepEqual(effects.at(-1), ["prepare", "Editor"]);
  // The host status that other callers read hides the same windows and their titles.
  const status = await computer.status(undefined, true);
  assert.deepEqual(
    status.windows.map((window) => window.application),
    ["Editor"]
  );
  assert.equal(JSON.stringify(status).includes("zsh"), false);
});
