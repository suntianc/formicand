import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectBackend } from "../desktop/backend.cjs";
import { installedPaths } from "../scripts/data-home.cjs";
import { launchWithFeedback, showStartupView } from "../desktop/startup-feedback.cjs";

async function setup(t) {
  const logs = await mkdtemp(join(tmpdir(), "formicand-startup-"));
  t.after(() => rm(logs, { recursive: true, force: true }));
  const file = join(logs, "desktop-startup.jsonl");
  const events = [];
  const f = {
    logs,
    language: "en",
    window: { isDestroyed: () => false },
    cancelled: () => false,
    delayMs: 1,
    showView({ openLog }) {
      return {
        loading() {
          events.push("loading");
          openLog();
        },
        fail: async (detail) => f.fail(detail),
        close: () => events.push("hidden")
      };
    },
    fail() {
      assert.fail("successful launch should not show a failure");
    },
    openLog(path) {
      assert.equal(path, file);
      events.push("log");
    },
    events,
    records: async () =>
      (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
  };
  return f;
}

test("fast launch writes its timeline without a loading view", async (t) => {
  const f = await setup(t);
  await launchWithFeedback({ ...f, launch: async (trace) => trace.mark("renderer_loaded") });
  const records = await f.records();
  assert.deepEqual(
    records.map((r) => r.stage),
    ["window_ready", "renderer_loaded"]
  );
  assert.deepEqual(f.events, []);
  assert.equal(records[0].attempt, records[1].attempt);
});

test("slow launch exposes its log and fades the view out once the renderer has loaded", async (t) => {
  const f = await setup(t);
  let resume;
  const waiting = new Promise((resolve) => {
    resume = resolve;
  });
  await launchWithFeedback({
    ...f,
    showView(input) {
      const view = f.showView(input);
      return {
        ...view,
        loading() {
          view.loading();
          resume();
        }
      };
    },
    launch: async (trace) => {
      await waiting;
      trace.mark("renderer_loaded");
    }
  });
  assert.deepEqual(f.events, ["loading", "log", "hidden"]);
  assert.deepEqual(
    (await f.records()).map((r) => r.stage),
    ["window_ready", "slow_start", "renderer_loaded"]
  );
});

test("failed launch shows its reason in the window and a retry shows progress at once", async (t) => {
  const f = await setup(t);
  let attempts = 0;
  f.fail = async (detail) => {
    f.events.push("failed");
    assert.match(detail, /\(connecting\)$/);
    return "retry";
  };
  await launchWithFeedback({
    ...f,
    delayMs: 60_000,
    launch: async (trace) => {
      if (++attempts === 1) throw new Error("credential-fixture");
      trace.mark("renderer_loaded");
    }
  });
  const records = await f.records();
  assert.deepEqual(
    records.map((r) => r.stage),
    ["window_ready", "startup_failed", "window_ready", "renderer_loaded"]
  );
  assert.equal(new Set(records.map((r) => r.attempt)).size, 2);
  assert.doesNotMatch(JSON.stringify(records), /credential-fixture/);
  assert.deepEqual(f.events, ["failed", "loading", "log", "hidden"]);
});

test("quitting after a failed launch does not start another backend", async (t) => {
  const f = await setup(t);
  f.fail = async () => "quit";
  assert.equal(
    await launchWithFeedback({
      ...f,
      launch: async () => {
        throw new Error("offline");
      }
    }),
    "quit"
  );
  assert.equal((await f.records()).length, 2);
  assert.deepEqual(f.events, ["hidden"]);
});

test("a window closed on the failure page ends the launch without quitting", async (t) => {
  const f = await setup(t);
  f.fail = async () => undefined;
  let attempts = 0;
  const result = await launchWithFeedback({
    ...f,
    launch: async () => {
      attempts++;
      throw new Error("offline");
    }
  });
  assert.equal(result, undefined);
  assert.equal(attempts, 1);
});

test("a failure before backend.log exists keeps its actionable OS cause without exposing the private path", async (t) => {
  const f = await setup(t);
  const error = Object.assign(new Error("EACCES: /private/path/with/secret"), { code: "EACCES" });
  f.fail = async (detail) => {
    assert.match(detail, /access.*data directory/i);
    assert.doesNotMatch(detail, /private.path|secret/);
    return "quit";
  };
  await launchWithFeedback({
    ...f,
    launch: async (trace) => {
      trace.mark("lock_wait");
      throw error;
    }
  });
  const records = await f.records();
  assert.equal(records.at(-1).reason, "access_denied");
  assert.doesNotMatch(JSON.stringify(records), /private.path|secret/);
});

test("missing packaged backend records a reason and supports retry before the service log is created", async (t) => {
  const f = await setup(t);
  const paths = installedPaths(join(f.logs, "missing-package"), f.logs, {});
  f.fail = async (detail) => {
    assert.match(detail, /missing_file/);
    assert.ok(!detail.includes(f.logs));
    return "quit";
  };
  const result = await launchWithFeedback({
    ...f,
    launch: (trace) => connectBackend(paths, undefined, process.execPath, trace)
  });
  assert.equal(result, "quit");
  assert.equal((await f.records()).at(-1).reason, "missing_file");
  await assert.rejects(access(join(paths.logs, "backend.log")), { code: "ENOENT" });
});

function fakeHost({ insertCSS = async () => {} } = {}) {
  const handlers = {};
  const windowHandlers = {};
  const host = { pages: [], removed: 0, closed: 0, focused: 0 };
  class WebContentsView {
    constructor() {
      this.webContents = {
        loadURL: async (url) => host.pages.push(decodeURIComponent(url.slice(url.indexOf(",") + 1))),
        on: (event, handler) => (handlers[event] = handler),
        setWindowOpenHandler: (handler) => (handlers.open = handler),
        isDestroyed: () => host.closed > 0,
        close: () => host.closed++,
        focus: () => host.focused++,
        insertCSS
      };
    }
    setBackgroundColor() {}
    setBounds() {}
  }
  const window = {
    getContentSize: () => [800, 600],
    contentView: { addChildView() {}, removeChildView: () => host.removed++ },
    on() {},
    once: (event, handler) => (windowHandlers[event] = handler),
    removeListener() {},
    isDestroyed: () => false,
    webContents: { focus: () => host.focused++ }
  };
  host.click = (url) => handlers["will-navigate"]({ url, preventDefault() {} });
  host.openWindow = (url) => handlers.open({ url });
  host.closeWindow = () => windowHandlers.closed();
  host.show = (openLog = () => {}) =>
    showStartupView({
      window,
      WebContentsView,
      labels: { loading: "L", log: "G", failed: "F", retry: "R", quit: "Q" },
      openLog
    });
  return host;
}

test("the startup view answers its buttons from links, including a modifier click, and escapes its detail", async () => {
  const host = fakeHost();
  let logs = 0;
  const view = host.show(() => logs++);
  view.loading();
  assert.match(host.pages[0], /role="status">L</);
  const choice = view.fail("<b>reason</b>");
  assert.match(host.pages[1], /&lt;b&gt;reason/);
  assert.equal(host.focused, 1);
  host.click("https://startup.invalid/log");
  assert.deepEqual(host.openWindow("https://startup.invalid/retry"), { action: "deny" });
  assert.equal(await choice, "retry");
  host.click("https://example.com/");
  assert.equal(logs, 1);
});

test("closing the startup view removes it once even when the page never applies the fade", async () => {
  const host = fakeHost({ insertCSS: () => new Promise(() => {}) });
  const view = host.show();
  view.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(host.removed, 1);
  assert.equal(host.focused, 1);
  view.close();
  host.closeWindow();
  assert.equal(host.removed, 1);
});

test("closing the window ends a wait on the failure page", async () => {
  const host = fakeHost();
  const choice = host.show().fail("x");
  host.closeWindow();
  assert.equal(await choice, undefined);
});

test("quitting the app ends a wait on the failure page and removes the view", async (t) => {
  const f = await setup(t);
  const quit = new AbortController();
  f.fail = () => {
    setImmediate(() => quit.abort());
    return new Promise(() => {});
  };
  const result = await launchWithFeedback({
    ...f,
    signal: quit.signal,
    launch: async () => {
      throw new Error("offline");
    }
  });
  assert.equal(result, undefined);
  assert.deepEqual(f.events, ["hidden"]);
});
