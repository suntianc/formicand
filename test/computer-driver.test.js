import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MacComputerDriver } from "../dist/src/gui/macos-driver.js";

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
  const { MacCaptureHost } = await import("../dist/src/gui/macos-share-process.js");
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

test("a capture macOS holds back tells the Agent to have the user check the permission notification", async () => {
  const { MacCaptureHost } = await import("../dist/src/gui/macos-share-process.js");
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
        assert.match(error.message, /通知中心/);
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
