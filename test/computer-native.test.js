import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { MacComputerDriver } from "../dist/src/kit/computer/macos-driver.js";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";

test(
  "native computer driver saves Chinese/Emoji/long/multiline input in an isolated app; movement refuses stale input",
  { timeout: 60_000 },
  async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS native driver");
      return;
    }
    const driver = new MacComputerDriver();
    const initial = await driver.status();
    if (!initial.available || !initial.screenRecording || !initial.accessibility) {
      t.skip(
        "native driver requires existing screen recording/accessibility permissions; no prompts in tests"
      );
      return;
    }
    if (initial.controlAvailable === false) {
      t.skip(`native input unavailable: ${initial.reason || "unlocked foreground desktop required"}`);
      return;
    }
    const root = await mkdtemp(join(tmpdir(), "formicand-computer-native-"));
    let child, fixturePid, foregroundChild, foregroundPid;
    const foregroundRoot = join(root, "foreground-state");
    const computer = new ComputerUse(driver);
    try {
      const contents = join(root, "FormicandCUAProbe.app", "Contents");
      await mkdir(join(contents, "MacOS"), { recursive: true });
      await writeFile(
        join(contents, "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.formicand.computer-use-probe</string><key>CFBundleExecutable</key><string>probe</string><key>CFBundleName</key><string>FormicandCUAProbe</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`
      );
      const binary = join(contents, "MacOS", "probe");
      execFileSync("/usr/bin/xcrun", ["swiftc", "test/fixtures/computer-window.swift", "-o", binary]);
      await writeFile(join(root, "events"), "");
      child = spawn("/usr/bin/open", ["-n", "-W", join(root, "FormicandCUAProbe.app"), "--args", root], {
        stdio: "ignore"
      });
      const events = [];
      const wait = async (predicate) => {
        for (let index = 0; index < 200; index++) {
          events.splice(
            0,
            events.length,
            ...(await readFile(join(root, "events"), "utf8"))
              .split("\n")
              .slice(0, -1)
              .filter(Boolean)
              .map((line) => JSON.parse(line))
          );
          const value = events.find(predicate);
          if (value) return value;
          if (child.exitCode !== null) throw new Error("isolated native window exited");
          await delay(50);
        }
        throw new Error(`isolated native window timed out: ${JSON.stringify(events)}`);
      };
      const ready = await wait((value) => value.ready);
      fixturePid = ready.pid;
      await delay(300);
      computer.connect(true);
      const grant = await computer.select("native-probe", ready.pid, ready.windowId, "control");
      let observation = await computer.observe("native-probe", grant.sessionId);
      await writeFile(join(root, "control"), "rename");
      await wait((entry) => entry.renamed);
      observation = await computer.observe("native-probe", grant.sessionId);
      assert.equal(observation.target.title, "Renamed native document");
      assert.equal(
        (await computer.select("native-probe", ready.pid, ready.windowId, "control")).sessionId,
        grant.sessionId
      );
      const focusObservation = async () => {
        const latest = await computer.observe("native-probe", grant.sessionId);
        await computer.act("native-probe", grant.sessionId, latest.observationId, { type: "activate" });
        return computer.observe("native-probe", grant.sessionId);
      };
      assert.deepEqual(
        Buffer.from(observation.image, "base64").subarray(0, 8),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      );
      await computer.act("native-probe", grant.sessionId, observation.observationId, { type: "activate" });
      await delay(250);
      observation = await computer.observe("native-probe", grant.sessionId);
      observation = await focusObservation();
      const fieldText = `Formicand CUA 中文 😀 ${"长文本".repeat(30)}`;
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "click",
        x: observation.width / 2,
        y: observation.height - 170,
        button: "left"
      });
      observation = await focusObservation();
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "key",
        keys: ["Meta", "a"]
      });
      observation = await focusObservation();
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "type",
        text: fieldText
      });
      observation = await focusObservation();
      if (process.env.FORMICAND_KEEP_CUA_PROBE === "1")
        await writeFile(".tmp/computer-native-probe.png", Buffer.from(observation.image, "base64"));
      await wait((value) => value.text === fieldText);
      observation = await focusObservation();
      if (observation.accessibilityText) assert.ok(observation.accessibilityText.includes(fieldText));
      if (process.env.FORMICAND_KEEP_CUA_PROBE === "1")
        await writeFile(".tmp/computer-native-probe.png", Buffer.from(observation.image, "base64"));
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "click",
        x: 100,
        y: observation.height - 80,
        button: "left"
      });
      observation = await focusObservation();
      const documentText = "第一行 😀\nSecond line 中文\n第三行";
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "type",
        text: documentText
      });
      observation = await focusObservation();
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "click",
        x: 550,
        y: observation.height - 276,
        button: "left"
      });
      await wait((value) => value.saved);
      assert.deepEqual(JSON.parse(await readFile(join(root, "saved.json"), "utf8")), {
        field: fieldText,
        document: documentText
      });
      // Keep a second, distinct app in the foreground for the rest of the input checks.
      await mkdir(foregroundRoot);
      await writeFile(join(foregroundRoot, "events"), "");
      const foregroundApp = join(root, "ForegroundProbe.app");
      await cp(join(root, "FormicandCUAProbe.app"), foregroundApp, { recursive: true });
      const plist = join(foregroundApp, "Contents", "Info.plist");
      await writeFile(
        plist,
        (await readFile(plist, "utf8")).replace(
          "org.formicand.computer-use-probe",
          "org.formicand.foreground-probe"
        )
      );
      await writeFile(join(root, "control"), "focus-input");
      await wait((value) => value.inputFocused);
      foregroundChild = spawn("/usr/bin/open", ["-n", "-W", foregroundApp, "--args", foregroundRoot], {
        stdio: "ignore"
      });
      for (let i = 0; i < 200; i++) {
        const events = (await readFile(join(foregroundRoot, "events"), "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(JSON.parse);
        foregroundPid = events.find((event) => event.active)?.pid;
        if (foregroundPid) break;
        await delay(50);
      }
      assert.ok(foregroundPid, "second fixture must own the foreground");
      // The save control advertises AXLink/AXPress. Clicks must use that action in the background.
      // A coordinate in the other editor must not report a successful caret move while input owns focus.
      const unfocusedEditor = await computer.observe("native-probe", grant.sessionId);
      await assert.rejects(
        computer.act("native-probe", grant.sessionId, unfocusedEditor.observationId, {
          type: "click",
          x: 90,
          y: unfocusedEditor.height - 77,
          button: "left"
        }),
        { errorCode: "background_input_unavailable", dispatchStatus: "not_sent" }
      );
      observation = await computer.observe("native-probe", grant.sessionId);
      assert.equal(observation.accessibility.available, true);
      const inputElement = observation.accessibility.elements.find(
        (element) => element.name === "Probe input" && element.actions.includes("set_value")
      );
      assert.ok(inputElement, "native editable AX input must be discoverable");
      // The same native control keeps its short ID across observations of the window session.
      observation = await computer.observe("native-probe", grant.sessionId);
      assert.equal(
        observation.accessibility.elements.find((element) => element.name === "Probe input")?.elementId,
        inputElement.elementId
      );
      const axText = "AX 中文 😀 value";
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "set_value",
        elementId: inputElement.elementId,
        value: axText
      });
      const waited = await computer.wait(
        "native-probe",
        grant.sessionId,
        { type: "element", name: "Probe input", value: axText, state: "present" },
        5000
      );
      assert.equal(waited.status, "condition_met");
      observation = waited.observation;
      const saveElement = observation.accessibility.elements.find(
        (element) => element.name === "Save probe" && element.actions.includes("press")
      );
      assert.ok(saveElement, "native save AX button must be discoverable");
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "press",
        elementId: saveElement.elementId
      });
      for (let index = 0; index < 100; index++) {
        if (JSON.parse(await readFile(join(root, "saved.json"), "utf8")).field === axText) break;
        await delay(50);
      }
      assert.equal(JSON.parse(await readFile(join(root, "saved.json"), "utf8")).field, axText);
      // A background click on the button's pixels reaches it through the transparent layer above the window.
      const pressedSave = (await wait((event) => event.saved)).saveCount;
      observation = await computer.observe("native-probe", grant.sessionId);
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "click",
        x: 550,
        y: observation.height - 276,
        button: "left"
      });
      await wait((event) => event.saved && event.saveCount > pressedSave);
      observation = await computer.observe("native-probe", grant.sessionId);
      await computer.act("native-probe", grant.sessionId, observation.observationId, {
        type: "key",
        keys: ["Enter"]
      });
      await wait((event) => event.characters === "\r" && event.foreground === foregroundPid);
      const previousSaveCount = Math.max(
        0,
        ...events.filter((entry) => entry.saved).map((entry) => entry.saveCount)
      );
      await writeFile(join(root, "control"), "delay-save-title");
      await wait((event) => event.delayArmed);
      observation = await computer.observe("native-probe", grant.sessionId);
      const delayedClick = await computer.act(
        "native-probe",
        grant.sessionId,
        observation.observationId,
        { type: "click", x: 550, y: observation.height - 276, button: "left" },
        undefined,
        true
      );
      assert.equal(delayedClick.dispatchStatus, "sent");
      assert.equal(delayedClick.observation.target.title, "Delayed save completed");
      assert.equal(delayedClick.observation.renderStability, "verified");
      assert.notEqual(delayedClick.observation.image, observation.image);
      await wait(
        (event) =>
          event.saved &&
          event.foreground === foregroundPid &&
          event.field === axText &&
          event.saveCount > previousSaveCount
      );
      assert.doesNotMatch(await readFile(join(foregroundRoot, "events"), "utf8"), /"resigned":true/);
      // Replacing the control with an identical label/value/identifier at its old
      // position must reject the old native identity, even with a fresh window credential.
      observation = await computer.observe("native-probe", grant.sessionId);
      const oldInput = observation.accessibility.elements.find(
        (element) => element.name === "Probe input" && element.actions.includes("set_value")
      );
      await writeFile(join(root, "control"), "replace");
      await wait((value) => value.replaced);
      await assert.rejects(
        computer.act("native-probe", grant.sessionId, observation.observationId, {
          type: "set_value",
          elementId: oldInput.elementId,
          value: "MUST_NOT_APPEAR"
        }),
        { errorCode: "stale_element", dispatchStatus: "not_sent" }
      );
      observation = await computer.observe("native-probe", grant.sessionId);
      if (process.env.FORMICAND_KEEP_CUA_PROBE === "1")
        await writeFile(".tmp/computer-native-saved.png", Buffer.from(observation.image, "base64"));
      await writeFile(join(root, "control"), "move");
      await wait((value) => value.moved);
      await assert.rejects(
        computer.act("native-probe", grant.sessionId, observation.observationId, {
          type: "type",
          text: "MUST_NOT_APPEAR"
        }),
        /位置和尺寸/
      );
      assert.equal(
        events.some((value) => value.text?.includes("MUST_NOT_APPEAR")),
        false
      );
      observation = await computer.observe("native-probe", grant.sessionId);
      await writeFile(join(root, "control"), "other");
      await wait((value) => value.otherWindow);
      await assert.rejects(
        computer.act("native-probe", grant.sessionId, observation.observationId, {
          type: "type",
          text: "MUST_NOT_APPEAR"
        }),
        /另一个窗口|失去焦点/
      );
      computer.finishTask("native-probe");
      await assert.rejects(computer.observe("native-probe", grant.sessionId), /已释放/);
    } finally {
      computer.releaseSessions();
      for (const [launcher, pid, directory] of [
        [foregroundChild, foregroundPid, foregroundRoot],
        [child, fixturePid, root]
      ]) {
        if (!launcher || launcher.exitCode !== null || launcher.signalCode !== null) continue;
        const exited = once(launcher, "exit");
        await writeFile(join(directory, "control"), "quit");
        const finished = await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })]);
        if (!finished) {
          if (pid) {
            try {
              process.kill(pid, "SIGTERM");
            } catch (error) {
              if (error.code !== "ESRCH") throw error;
            }
          }
          launcher.kill("SIGTERM");
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("native cursor is ordered above its target without taking focus or receiving mouse input", async (t) => {
  if (process.platform !== "darwin") return t.skip("macOS native cursor");
  const root = await mkdtemp(join(tmpdir(), "formicand-cursor-"));
  try {
    const binary = join(root, "cursor-probe");
    execFileSync("/usr/bin/xcrun", [
      "swiftc",
      "-parse-as-library",
      "src/gui/macos-cursor.swift",
      "test/fixtures/computer-cursor.swift",
      "-o",
      binary
    ]);
    try {
      execFileSync(binary, { timeout: 10000 });
    } catch (error) {
      if (error.status === 77) return t.skip("No display attached");
      throw error;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "native Chrome observations distinguish static content, slow navigation, and a loading screen",
  { timeout: 40_000 },
  async (t) => {
    if (process.platform !== "darwin") return t.skip("requires macOS");
    try {
      await access("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    } catch (error) {
      if (error.code === "ENOENT") return t.skip("requires installed Chrome");
      throw error;
    }
    const driver = new MacComputerDriver();
    const status = await driver.status();
    if (
      !status.available ||
      !status.screenRecording ||
      !status.accessibility ||
      status.controlAvailable === false
    )
      return t.skip("requires an unlocked desktop with native capture and input permissions");

    const browser = await chromium.launch({ channel: "chrome", headless: false });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const title = `Formicand render fixture ${process.pid}`;
    const inputs = [];
    page.on("console", (message) => {
      if (message.text() === "fixture click") inputs.push(message.text());
    });
    await page.route(/^http:\/\/(?:formicand-render|formicand-topic)\.test\//, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><title>${title}</title>
        <style>body{background:#385ea8}main,main a{position:fixed;inset:0;display:grid;place-items:center}</style>
        <nav>Forum navigation</nav><main><a href="http://formicand-topic.test/topic">Topic list</a></main>
        <script>
          const main = document.querySelector("main");
          function loading() {
            document.body.style.background = "white";
            main.setAttribute("aria-busy", "true");
            main.innerHTML = '<div role="status">Loading…</div>';
          }
          if (location.pathname === "/topic") {
            loading();
            setTimeout(() => {
              document.body.style.background = "#299765";
              main.removeAttribute("aria-busy");
              main.innerHTML = '<a href="/next">Topic body</a>';
            }, 4800);
          }
          main.onclick = event => {
            console.log("fixture click");
            if (location.pathname !== "/topic") return;
            event.preventDefault();
            history.pushState(null, "", "/next");
            loading();
          };
        </script>`
      })
    );
    await page.goto("http://formicand-render.test/");
    let target;
    for (let attempt = 0; attempt < 20 && !target; attempt++) {
      target = (await driver.status()).windows.find((window) => window.title.includes(title));
      if (!target) await delay(100);
    }
    assert.ok(target, "isolated Chrome window missing");
    const computer = new ComputerUse(driver);
    t.after(() => computer.finishTask("fixture"));
    computer.connect(true);
    const { sessionId } = await computer.select("fixture", target.pid, target.windowId, "control");
    const observed = await computer.observe("fixture", sessionId, undefined, 1);
    assert.equal(observed.accessibility.elements.length, 1);
    assert.equal(observed.pageLoadState, "content_present");
    assert.equal(observed.renderStability, "verified");
    async function click(frame) {
      const result = await computer.act(
        "fixture",
        sessionId,
        frame.observationId,
        {
          type: "click",
          x: Math.floor(frame.width * 0.5),
          y: Math.floor(frame.height * 0.6),
          button: "left"
        },
        undefined,
        true
      );
      assert.equal(result.dispatchStatus, "sent");
      assert.ok(result.observation, result.observationError);
      return result.observation;
    }
    function isWhite(frame) {
      const pixels = PNG.sync.read(Buffer.from(frame.image, "base64"));
      const offset = 4 * (Math.floor(pixels.height * 0.75) * pixels.width + Math.floor(pixels.width * 0.7));
      return pixels.data.subarray(offset, offset + 3).every((channel) => channel > 230);
    }
    const topic = await click(observed);
    assert.equal(topic.renderStability, "verified");
    assert.equal(topic.pageLoadState, "content_present");
    assert.match(topic.accessibilityText, /Topic body/);
    assert.equal(isWhite(topic), false);
    const loading = await click(topic);
    assert.equal(loading.renderStability, "unverified");
    assert.equal(loading.pageLoadState, "loading");
    assert.equal(isWhite(loading), true);
    await page.evaluate(() => {
      const main = document.querySelector("main");
      main.removeAttribute("aria-busy");
      main.innerHTML = "<p>Animated topic</p>";
      main.animate([{ opacity: 1 }, { opacity: 0.2 }], {
        duration: 1200,
        iterations: Infinity,
        direction: "alternate"
      });
    });
    const animated = await computer.observe("fixture", sessionId);
    assert.equal(animated.pageLoadState, "content_present");
    assert.equal(animated.renderStability, "unverified");
    await page.evaluate(() => document.querySelector("main").replaceChildren());
    const empty = await computer.observe("fixture", sessionId);
    assert.equal(empty.pageLoadState, "empty");
    assert.equal(empty.renderStability, "unverified");
    assert.equal(inputs.length, 2);
  }
);

test(
  "native Chrome receives typed text one key at a time, presses Enter in the same action and reports a popup window",
  { timeout: 40_000 },
  async (t) => {
    if (process.platform !== "darwin") return t.skip("requires macOS");
    try {
      await access("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    } catch (error) {
      if (error.code === "ENOENT") return t.skip("requires installed Chrome");
      throw error;
    }
    const driver = new MacComputerDriver();
    const status = await driver.status();
    if (
      !status.available ||
      !status.screenRecording ||
      !status.accessibility ||
      status.controlAvailable === false
    )
      return t.skip("requires an unlocked desktop with native capture and input permissions");
    const browser = await chromium.launch({ channel: "chrome", headless: false });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const title = `Formicand keyboard fixture ${process.pid}`;
    // Web terminals read each keydown's key, as this page does.
    await page.route("http://formicand-keys.test/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><title>${title}</title>
        <button onclick="window.open('about:blank', 'popup', 'width=400,height=300')">Open popup</button>
        <textarea id="term" style="position:fixed;inset:40px 0 0 0;width:100%"></textarea>
        <script>
          window.received = "";
          term.addEventListener("keydown", (event) => {
            window.received += event.key === "Enter" ? "\\r" : event.key.length === 1 ? event.key : "";
            event.preventDefault();
          });
        </script>`
      })
    );
    await page.goto("http://formicand-keys.test/");
    let target;
    for (let attempt = 0; attempt < 20 && !target; attempt++) {
      target = (await driver.status()).windows.find((window) => window.title.includes(title));
      if (!target) await delay(100);
    }
    assert.ok(target, "isolated Chrome window missing");
    const computer = new ComputerUse(driver);
    t.after(() => computer.finishTask("fixture"));
    computer.connect(true);
    const { sessionId } = await computer.select("fixture", target.pid, target.windowId, "control");
    // A freshly opened Chrome window has keyboard focus in its address bar.
    const clicked = await computer.act(
      "fixture",
      sessionId,
      (await computer.observe("fixture", sessionId)).observationId,
      { type: "click", x: 300, y: 300, button: "left" },
      undefined,
      true
    );
    const observed = clicked.observation;
    const text = "python3 -c 'print(sum(range(100)))'; echo 中文-done-0123456789-abcdefghijklmnop";
    const typed = await computer.act(
      "fixture",
      sessionId,
      observed.observationId,
      { type: "type", text, keys: ["Return"] },
      undefined,
      true
    );
    assert.equal(typed.dispatchStatus, "sent");
    assert.equal(await page.evaluate(() => window.received), text + "\r");
    const button = typed.observation.accessibility.elements.find((element) => element.name === "Open popup");
    assert.ok(button);
    const pressed = await computer.act(
      "fixture",
      sessionId,
      typed.observation.observationId,
      { type: "press", elementId: button.elementId },
      undefined,
      true
    );
    assert.equal(pressed.openedWindows?.length, 1);
    assert.equal(pressed.openedWindows[0].pid, target.pid);
  }
);
