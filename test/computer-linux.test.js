import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createComputerPlatform } from "../dist/src/kit/computer/computer-platform.js";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";
import { LinuxComputerDriver } from "../dist/src/kit/computer/linux-driver.js";

const fixture = resolve("test/fixtures/computer-use-linux-fixture.mjs");

async function desktop(t, env = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-linux-computer-"));
  const log = join(root, "calls.jsonl");
  const saved = { ...process.env };
  Object.assign(process.env, { LINUX_FIXTURE_LOG: log, ...env });
  const driver = new LinuxComputerDriver(process.execPath, [fixture]);
  const computer = new ComputerUse(driver);
  computer.connect(true);
  t.after(async () => {
    computer.releaseSessions();
    process.env = saved;
    await rm(root, { recursive: true, force: true });
  });
  const calls = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { computer, calls };
}

test("Linux windows come from computer-use-linux, without terminals, secret stores or windows it cannot target", async (t) => {
  const { computer } = await desktop(t);
  const found = await computer.discover("task");
  assert.deepEqual(
    found.windows.map((window) => [window.application, window.windowId]),
    [["org.gnome.TextEditor", 4_294_967_301]]
  );
  assert.deepEqual(found.blockedApplications.map((entry) => entry.reason).sort(), [
    "密码管理器",
    "本机终端",
    "本机终端"
  ]);
});

test("a Linux window is observed with its AT-SPI controls and operated through them and its screenshot pixels", async (t) => {
  const { computer, calls } = await desktop(t);
  const session = await computer.select("task", 4242, 4_294_967_301, "control");
  const observed = await computer.observe("task", session.sessionId);
  assert.equal(observed.width, 400);
  assert.match(observed.accessibilityText, /Save/);
  const lines = observed.accessibility.elements.map((element) => [
    element.role,
    element.name,
    element.actions
  ]);
  assert.deepEqual(lines, [
    ["frame", "Notes", []],
    ["push button", "Save", ["press"]],
    ["text", "Body", ["set_value"]]
  ]);
  const save = observed.accessibility.elements.find((element) => element.name === "Save");
  const pressed = await computer.act("task", session.sessionId, observed.observationId, {
    type: "press",
    elementId: save.elementId
  });
  assert.equal(pressed.dispatchStatus, "sent");
  const again = await computer.observe("task", session.sessionId);
  await computer.act("task", session.sessionId, again.observationId, {
    type: "click",
    x: 40,
    y: 30,
    button: "left"
  });
  const third = await computer.observe("task", session.sessionId);
  await computer.act("task", session.sessionId, third.observationId, {
    type: "type",
    text: "你好",
    keys: ["Enter"]
  });
  const fourth = await computer.observe("task", session.sessionId);
  await computer.act("task", session.sessionId, fourth.observationId, {
    type: "key",
    keys: ["Control", "s"]
  });
  const sent = (await calls()).filter((call) => !["list_windows", "get_app_state"].includes(call.name));
  const target = { window_id: 4_294_967_301, pid: 4242 };
  assert.deepEqual(sent, [
    // Pressing a control goes through accessibility, not the focus.
    { name: "perform_action", args: { element_identifier: ":1.40/org/a11y/atspi/accessible/7", ...target } },
    // Input through the focus or pointer raises the window first.
    { name: "activate_window", args: target },
    // Screenshot pixels at scale 0.5 are window-relative points twice as far.
    { name: "click", args: { ...target, x: 80, y: 60, relative: true, button: "left" } },
    { name: "activate_window", args: target },
    { name: "type_text", args: { ...target, text: "你好" } },
    // The Enter after typing is checked on its own.
    { name: "activate_window", args: target },
    { name: "press_key", args: { ...target, key: "Enter" } },
    { name: "activate_window", args: target },
    { name: "press_key", args: { ...target, key: "Control+s" } }
  ]);
});

test("Linux typing, keys and clicks are not sent when the window does not hold the focus", async (t) => {
  const { computer, calls } = await desktop(t, { LINUX_FIXTURE_UNFOCUSED: "1" });
  const session = await computer.select("task", 4242, 4_294_967_301, "control");
  for (const action of [
    { type: "type", text: "rm -rf ~", keys: ["Enter"] },
    { type: "key", keys: ["Enter"] },
    { type: "click", x: 1, y: 1, button: "left" },
    { type: "scroll", x: 1, y: 1, direction: "down", amount: 5 }
  ]) {
    const observed = await computer.observe("task", session.sessionId);
    await assert.rejects(computer.act("task", session.sessionId, observed.observationId, action), (error) => {
      assert.equal(error.errorCode, "window_not_focused");
      assert.equal(error.dispatchStatus, "not_sent");
      return true;
    });
  }
  const sent = (await calls()).map((call) => call.name);
  assert.deepEqual(
    sent.filter((name) => !["list_windows", "get_app_state", "activate_window"].includes(name)),
    []
  );
});

test("a Linux action the desktop refuses reports that input may have gone out", async (t) => {
  const { computer } = await desktop(t, { LINUX_FIXTURE_REFUSE: "click" });
  const session = await computer.select("task", 4242, 4_294_967_301, "control");
  const observed = await computer.observe("task", session.sessionId);
  await assert.rejects(
    computer.act("task", session.sessionId, observed.observationId, {
      type: "click",
      x: 1,
      y: 1,
      button: "left"
    }),
    (error) => {
      assert.match(error.message, /the portal refused input/);
      assert.equal(error.dispatchStatus, "unknown");
      return true;
    }
  );
});

test("Linux gets window access only with a desktop session and the computer-use-linux command", async () => {
  const status = (command, env) =>
    createComputerPlatform("/srv/app", "linux", "x64", "6.8.0", undefined, command, env).driver.status();
  assert.match((await status(undefined, { WAYLAND_DISPLAY: "wayland-0" })).reason, /尚未提供窗口访问/);
  assert.match((await status("computer-use-linux", {})).reason, /没有图形桌面/);
  const missing = await status("/srv/missing/computer-use-linux", { WAYLAND_DISPLAY: "wayland-0" });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /没有找到 computer-use-linux/);
});
