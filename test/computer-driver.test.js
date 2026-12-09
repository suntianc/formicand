import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MacComputerDriver } from "../dist/src/kit/computer/macos-driver.js";

test("native subprocess error envelopes preserve dispatch certainty; aborted sent requests remain unknown", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("Mac driver subprocess protocol");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "formicand-computer-driver-"));
  const executable = join(root, "fixture.mjs");
  const target = {
    pid: 1,
    windowId: 2,
    bundleId: "org.formicand.fixture",
    application: "Fixture",
    title: "Protocol"
  };
  const frame = { width: 1, height: 1, image: "unused", frame: { x: 0, y: 0, width: 1, height: 1 } };
  let active, controller;
  try {
    const helper = (response) =>
      writeFile(
        executable,
        `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(${JSON.stringify(response)}); process.exit(1); });\n`,
        { mode: 0o700 }
      );
    for (const dispatchStatus of ["not_sent", "sent", "unknown"]) {
      await helper(
        JSON.stringify({
          error: "isolated protocol failure",
          errorCode: "native_action_failed",
          dispatchStatus
        })
      );
      const driver = new MacComputerDriver(executable);
      await assert.rejects(driver.act(target, { type: "activate" }, frame, new AbortController().signal), {
        errorCode: "native_action_failed",
        dispatchStatus,
        requiresObservation: true
      });
    }
    await helper("invalid response");
    await assert.rejects(
      new MacComputerDriver(executable).act(
        target,
        { type: "activate" },
        frame,
        new AbortController().signal
      ),
      { errorCode: "invalid_driver_response", dispatchStatus: "unknown" }
    );
    const marker = join(root, "sent");
    await writeFile(
      executable,
      `#!${process.execPath}\nimport {writeFileSync} from "node:fs"; process.stdin.resume(); process.stdin.on("end", () => { writeFileSync(${JSON.stringify(marker)}, "dispatched"); setInterval(() => {}, 1000); });\n`,
      { mode: 0o700 }
    );
    const abort = new AbortController();
    controller = abort;
    const acting = new MacComputerDriver(executable).act(target, { type: "activate" }, frame, abort.signal);
    active = acting;
    const rejected = assert.rejects(acting, {
      name: "AbortError",
      dispatchStatus: "unknown",
      requiresObservation: true
    });
    for (let index = 0; index < 100; index++) {
      if (await readFile(marker, "utf8").catch(() => "")) break;
      await delay(10);
    }
    assert.equal(await readFile(marker, "utf8"), "dispatched");
    abort.abort();
    await rejected;
  } finally {
    controller?.abort();
    await active?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("capture host keeps observation and overlapping projections in one process and retires after the last stream", async () => {
  const { MacCaptureHost } = await import("../dist/src/kit/computer/macos-share-process.js");
  const root = await mkdtemp(join(tmpdir(), "formicand-capture-protocol-"));
  const executable = join(root, "helper.cjs");
  const log = join(root, "requests.jsonl");
  const broker = new MacCaptureHost(executable);
  try {
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require("node:fs");
const lines = require("node:readline").createInterface({input:process.stdin});
lines.on("line", line => {
  const m = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.pid, m.operation]) + "\\n");
  if (m.operation === "close") console.log(JSON.stringify({closed:m.id,userStopped:false}));
  else if (m.target.windowId === 99) console.log(JSON.stringify({id:m.id,error:"窗口不可用",errorCode:"window_unavailable"}));
  else console.log(JSON.stringify({id:m.id,result:m.operation==="open" ? m.target : {pid:process.pid,maxElements:m.maxElements}}));
});
`,
      { mode: 0o700 }
    );
    const target = {
      pid: 11,
      windowId: 12,
      bundleId: "org.formicand.one",
      application: "One",
      title: "Test"
    };
    const signals = [new AbortController(), new AbortController()];
    const ended = [];
    for (let i = 0; i < 2; i++)
      await broker.project(signals[i].signal, i, (user) => ended.push(user), { ...target, windowId: 12 + i });
    const live = new AbortController();
    const initial = await broker.observe(target, live.signal, 640);
    assert.equal(initial.maxElements, 640);
    await assert.rejects(broker.observe({ ...target, windowId: 99 }, live.signal), {
      errorCode: "window_unavailable",
      dispatchStatus: "not_sent"
    });
    signals[0].abort();
    for (let i = 0; i < 100 && !ended.length; i++) await delay(10);
    assert.deepEqual(ended, [false]);
    await delay(1200);
    assert.equal((await broker.observe(target, live.signal)).pid, initial.pid);
    const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(new Set(calls.map((row) => row[0])).size, 1);
    signals[1].abort();
    for (let i = 0; i < 200; i++) {
      try {
        process.kill(initial.pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") break;
        throw error;
      }
      await delay(15);
    }
    assert.throws(() => process.kill(initial.pid, 0), { code: "ESRCH" });
    assert.notEqual((await broker.observe(target, live.signal)).pid, initial.pid);
    broker.stop();
    await writeFile(
      executable,
      `#!${process.execPath}\nprocess.stdin.once("data",()=> console.log("null"));\n`,
      { mode: 0o700 }
    );
    await assert.rejects(broker.observe(target, live.signal), /格式无效/);
  } finally {
    broker.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("a capture macOS holds back tells the Agent to stop retrying", async () => {
  const { MacCaptureHost } = await import("../dist/src/kit/computer/macos-share-process.js");
  const root = await mkdtemp(join(tmpdir(), "formicand-capture-stalled-"));
  const executable = join(root, "helper.cjs");
  const broker = new MacCaptureHost(executable, 150);
  try {
    // Like ReplayKit waiting on the user: the request is read and never answered.
    await writeFile(executable, `#!${process.execPath}\nprocess.stdin.resume();\n`, { mode: 0o700 });
    const target = {
      pid: 11,
      windowId: 12,
      bundleId: "org.formicand.one",
      application: "One",
      title: "Test"
    };
    const live = new AbortController();
    await assert.rejects(
      broker.project(live.signal, 0, () => {}, target),
      (error) => {
        assert.equal(error.status, 408);
        assert.equal(error.errorCode, "driver_timeout");
        assert.equal(error.dispatchStatus, "not_sent");
        assert.match(error.message, /不要反复重试/);
        return true;
      }
    );
    // A caller that gives up itself still sees its own reason.
    const cancelled = new AbortController();
    const pending = broker.observe(target, cancelled.signal);
    cancelled.abort(new Error("caller stopped"));
    await assert.rejects(pending, /caller stopped/);
  } finally {
    broker.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("a session's cursor first appears where its first action lands", async (t) => {
  if (process.platform !== "darwin") return t.skip("Mac driver cursor protocol");
  const root = await mkdtemp(join(tmpdir(), "formicand-computer-cursor-"));
  const executable = join(root, "helper.mjs");
  const cues = join(root, "cues");
  const target = {
    pid: 1,
    windowId: 2,
    bundleId: "org.formicand.fixture",
    application: "Fixture",
    title: "Cursor"
  };
  const frame = { width: 1, height: 1, image: "unused", frame: { x: 0, y: 0, width: 1, height: 1 } };
  const lifetime = new AbortController();
  try {
    await writeFile(
      executable,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "--cursor-host") {
  createInterface({ input: process.stdin }).on("line", (line) => appendFileSync(${JSON.stringify(cues)}, line + "\\n"));
} else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    process.stderr.write("cursor " + JSON.stringify({ x: 240, y: 180, label: "" }) + "\\n");
    setTimeout(() => process.stdout.write("{}"), 50);
  });
}
`,
      { mode: 0o700 }
    );
    const driver = new MacComputerDriver(executable);
    driver.startCursor(target, lifetime.signal);
    await delay(150);
    assert.equal(await readFile(cues, "utf8").catch(() => ""), "");
    await driver.act(target, { type: "activate" }, frame, new AbortController().signal);
    let logged = "";
    for (let index = 0; index < 100 && !logged; index++) {
      logged = await readFile(cues, "utf8").catch(() => "");
      if (!logged) await delay(10);
    }
    assert.deepEqual(JSON.parse(logged.split("\n")[0]), { x: 240, y: 180, label: "" });
  } finally {
    lifetime.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("Mac pointer, keyboard and menu input go through a resident Cua Driver", async (t) => {
  if (process.platform !== "darwin") return t.skip("Mac driver Cua protocol");
  const { mkdir } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "formicand-computer-cua-"));
  const executable = join(root, "helper.mjs");
  const cua = join(root, "formicand-computer-use-cua", "cua-driver");
  const log = join(root, "cua.jsonl");
  const scenario = join(root, "scenario.json");
  const cues = join(root, "cues");
  const home = join(root, "cua-home");
  const target = {
    pid: 7,
    windowId: 8,
    bundleId: "org.formicand.fixture",
    application: "Fixture",
    title: "Cua"
  };
  // The observation image is half the window's size in points; Cua's own capture is 0.75 of it.
  const frame = {
    width: 200,
    height: 100,
    image: "unused",
    frame: { x: 10, y: 20, width: 400, height: 200 }
  };
  const lifetime = new AbortController();
  const read = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  try {
    await mkdir(join(root, "formicand-computer-use-cua"));
    await writeFile(
      executable,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "--cursor-host")
  createInterface({ input: process.stdin }).on("line", (line) => appendFileSync(${JSON.stringify(cues)}, line + "\\n"));
else {
  process.stdin.resume();
  process.stdin.on("end", () => process.stdout.write("{}"));
}
`,
      { mode: 0o700 }
    );
    await writeFile(
      cua,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const env = Object.fromEntries(["DO_NOT_TRACK", "CUA_DRIVER_RS_TELEMETRY_ENABLED", "CUA_DRIVER_RS_UPDATE_CHECK", "CUA_DRIVER_RS_HOME"].map((k) => [k, process.env[k]]));
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const call = m.method === "tools/call" ? m.params : { name: m.method };
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env, ...call }) + "\\n");
  const plan = JSON.parse(readFileSync(${JSON.stringify(scenario)}, "utf8"));
  if (call.name === "initialize") return console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { capabilities: { tools: {} } } }));
  if (plan.hang === call.name) return;
  const result = call.name === "get_window_state"
    ? { structuredContent: { window_bounds: plan.bounds, screenshot_width: 300 } }
    : plan[call.name] ?? { structuredContent: { effect: "confirmed" } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
});
`,
      { mode: 0o700 }
    );
    const plan = (value) =>
      writeFile(scenario, JSON.stringify({ bounds: { x: 10, y: 20, width: 400, height: 200 }, ...value }));
    await plan({});
    const driver = new MacComputerDriver(executable, home);
    driver.startCursor(target, lifetime.signal);
    const act = (action, signal = new AbortController().signal) => driver.act(target, action, frame, signal);

    assert.deepEqual(await act({ type: "click", x: 50, y: 25, button: "right" }), { effectVerified: true });
    let calls = await read();
    assert.deepEqual(calls[0].argv, ["mcp", "--direct", "--embedded", "--no-overlay"]);
    assert.deepEqual(calls[0].env, {
      DO_NOT_TRACK: "1",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
      CUA_DRIVER_RS_UPDATE_CHECK: "0",
      CUA_DRIVER_RS_HOME: home
    });
    assert.deepEqual(
      calls.map((call) => call.name),
      ["initialize", "get_window_state", "click"]
    );
    assert.equal(calls[1].arguments.include_accessibility_tree, false);
    // 50 image pixels = 100 points = 75 Cua pixels.
    assert.deepEqual(calls[2].arguments, { pid: 7, window_id: 8, x: 75, y: 37.5, button: "right" });

    await act({ type: "drag", x: 0, y: 0, toX: 100, toY: 50 });
    await act({ type: "scroll", x: 20, y: 10, direction: "down", amount: 2 });
    await act({ type: "key", keys: ["c", "Meta"] });
    await act({ type: "key", keys: ["Backspace"] });
    await act({ type: "type", text: "你好" });
    await act({ type: "menu", path: ["File", "Save As…"] });
    calls = (await read()).filter((call) => call.name !== "get_window_state").slice(2);
    assert.deepEqual(
      calls.map((call) => [call.name, call.arguments]),
      [
        ["drag", { pid: 7, window_id: 8, from_x: 0, from_y: 0, to_x: 150, to_y: 75 }],
        ["scroll", { pid: 7, window_id: 8, x: 30, y: 15, direction: "down", amount: 2 }],
        ["hotkey", { pid: 7, window_id: 8, keys: ["cmd", "c"] }],
        ["press_key", { pid: 7, window_id: 8, key: "backspace" }],
        ["type_text", { pid: 7, window_id: 8, text: "你好" }],
        ["invoke_menu", { pid: 7, window_id: 8, path: ["File", "Save As…"] }]
      ]
    );
    assert.equal(new Set((await read()).map((call) => call.pid)).size, 1);
    let shown = "";
    for (let index = 0; index < 100 && !shown; index++) {
      shown = await readFile(cues, "utf8").catch(() => "");
      if (!shown) await delay(10);
    }
    // The cursor marks the click in screen points: window origin plus 100 by 50.
    assert.deepEqual(JSON.parse(shown.split("\n")[0]), { x: 110, y: 70, label: "" });

    await plan({ bounds: { x: 11, y: 20, width: 400, height: 200 } });
    const before = (await read()).length;
    await assert.rejects(act({ type: "double_click", x: 5, y: 5 }), {
      errorCode: "target_changed",
      dispatchStatus: "not_sent"
    });
    assert.deepEqual(
      (await read()).slice(before).map((call) => call.name),
      ["get_window_state"]
    );

    await plan({
      type_text: {
        isError: true,
        structuredContent: { code: "background_unavailable", effect: "refused", reason: "web content" }
      },
      press_key: { isError: true, structuredContent: { code: "delivery_failed" } },
      hotkey: { structuredContent: { effect: "unverifiable" } }
    });
    await assert.rejects(act({ type: "type", text: "x" }), {
      errorCode: "background_unavailable",
      dispatchStatus: "not_sent",
      requiresObservation: true
    });
    await assert.rejects(act({ type: "key", keys: ["Enter"] }), { dispatchStatus: "unknown" });
    assert.deepEqual(await act({ type: "key", keys: ["Meta", "v"] }), { effectVerified: false });

    // After the Agent activates the window, its input goes through the foreground.
    await plan({});
    await act({ type: "activate" });
    await act({ type: "key", keys: ["Enter"] });
    assert.equal((await read()).at(-1).arguments.delivery_mode, "foreground");

    // Cancelling input in flight ends the driver; the next action starts a new one.
    await plan({ hang: "press_key" });
    const abort = new AbortController();
    const pending = act({ type: "key", keys: ["Enter"] }, abort.signal);
    for (let index = 0; index < 100 && (await read()).at(-1).name !== "press_key"; index++) await delay(10);
    const first = (await read()).at(-1).pid;
    abort.abort();
    await assert.rejects(pending, { name: "AbortError", dispatchStatus: "unknown" });
    await plan({});
    await act({ type: "key", keys: ["Enter"] });
    assert.notEqual((await read()).at(-1).pid, first);
  } finally {
    lifetime.abort();
    await rm(root, { recursive: true, force: true });
  }
});
