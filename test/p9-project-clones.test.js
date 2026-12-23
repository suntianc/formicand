import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { createProjectClones } from "../web/assets/controllers/project-clones.js";

const view = (cloneId, state, extra = {}) => ({
  cloneId,
  state,
  progress: 0,
  name: cloneId,
  destination: `/work/${cloneId}`,
  updatedAt: state === "cloning" ? "t0" : "t1",
  ...extra
});

function fixture(t, { focused = true, notify, backend = () => "backend-a", hold, listing } = {}) {
  const { window, document } = parseHTML('<html><body><div id="project-list"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight
  };
  globalThis.window = window;
  globalThis.document = document;
  globalThis.innerWidth = 1200;
  globalThis.innerHeight = 800;
  Object.defineProperty(document, "visibilityState", { value: focused ? "visible" : "hidden" });
  document.hasFocus = () => focused;
  let listed = [];
  let offline = false;
  let refuse;
  const calls = [];
  const toasts = [];
  const completed = [];
  let changes = 0;
  const clones = createProjectClones({
    api: async (path, options = {}) => {
      calls.push(`${options.method ?? "GET"} ${path}`);
      if (path === "/api/project-clones") {
        if (offline) throw new Error("后端连接中断");
        const answer = { clones: listed };
        await hold?.();
        return answer;
      }
      if (refuse) throw new Error(refuse);
      return {};
    },
    showToast: (message, options) => toasts.push({ message, ...options }),
    notify,
    getBackendId: backend,
    onChanged: () => {
      changes += 1;
      root.innerHTML = clones.markup();
    },
    onCompleted: async (projects) => {
      completed.push(...projects);
      await listing?.();
    }
  });
  const root = document.querySelector("#project-list");
  clones.bind(root);
  t.after(async () => {
    // An empty list ends the polling a running clone keeps up.
    listed = [];
    offline = false;
    await clones.refresh();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return {
    clones,
    root,
    calls,
    toasts,
    completed,
    window,
    changes: () => changes,
    list: (next) => {
      listed = next;
    },
    offline: (value) => {
      offline = value;
    },
    refuse: (message) => {
      refuse = message;
    }
  };
}

test("a running clone is a row with its progress and a cancel button", async (t) => {
  const f = fixture(t);
  f.list([
    view("site", "cloning", { progress: 42 }),
    view("big", "failed", { error: "early EOF", retryable: true })
  ]);
  await f.clones.refresh();
  const rows = [...f.root.querySelectorAll("[data-clone]")];
  assert.deepEqual(
    rows.map((row) => [row.dataset.clone, row.dataset.cloneState]),
    [
      ["site", "cloning"],
      ["big", "failed"]
    ]
  );
  assert.equal(rows[0].querySelector(".project-clone-status").textContent, "42%");
  assert.ok(rows[0].querySelector("[data-clone-cancel]"));
  assert.equal(rows[1].querySelector(".project-clone-status").textContent, "克隆失败");
  assert.ok(rows[1].querySelector("[data-clone-retry]"));
  assert.ok(rows[1].querySelector("[data-clone-remove]"));
  // Nothing finished while this list was watching, so nothing is announced.
  assert.deepEqual(f.toasts, []);
});

test("an automatic retry shows its count instead of the percentage", async (t) => {
  const f = fixture(t);
  f.list([view("site", "cloning", { progress: 12, attempt: 1 })]);
  await f.clones.refresh();
  const row = f.root.querySelector("[data-clone]");
  assert.equal(row.dataset.cloneState, "retrying");
  assert.equal(row.querySelector(".project-clone-status").textContent, "重试 1/2");
});

test("a finished clone lists its project first, leaves the rows and is announced in the window", async (t) => {
  const f = fixture(t);
  // The backend lists a clone from the moment it starts.
  f.list([view("site", "cloning")]);
  await f.clones.started(view("site", "cloning"));
  const project = { projectId: "project_1", projectName: "site" };
  f.list([view("site", "completed", { progress: 100, project })]);
  await f.clones.refresh();
  assert.deepEqual(f.completed, [project]);
  assert.equal(f.root.querySelector("[data-clone]"), null);
  assert.deepEqual(f.toasts, [
    { message: "site 已克隆完成", tone: "success", icon: undefined, detail: "/work/site" }
  ]);
});

test("away from the window a failure becomes a system notice naming no project", async (t) => {
  const notices = [];
  const f = fixture(t, {
    focused: false,
    notify: async (notice) => {
      notices.push(notice);
      return true;
    }
  });
  // The backend lists a clone from the moment it starts.
  f.list([view("big", "cloning")]);
  await f.clones.started(view("big", "cloning"));
  f.list([view("big", "failed", { error: "early EOF", retryable: true })]);
  await f.clones.refresh();
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "big 克隆失败");
  assert.equal(notices[0].body, "early EOF");
  assert.equal(notices[0].backendId, "backend-a");
  assert.equal("projectId" in notices[0], false);
  assert.deepEqual(f.toasts, []);
  // The failed row stays for retry or removal.
  assert.equal(f.root.querySelector("[data-clone]").dataset.cloneState, "failed");
});

test("a notice the host cannot show falls back to the window's own", async (t) => {
  const f = fixture(t, { focused: false, notify: async () => false });
  // The backend lists a clone from the moment it starts.
  f.list([view("site", "cloning")]);
  await f.clones.started(view("site", "cloning"));
  f.list([view("site", "completed", { progress: 100, project: { projectId: "project_1" } })]);
  await f.clones.refresh();
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(f.toasts.length, 1);
  assert.equal(f.toasts[0].message, "site 已克隆完成");
});

test("the row's buttons and menu cancel, retry and remove", async (t) => {
  const f = fixture(t);
  f.list([view("site", "cloning"), view("big", "failed", { retryable: true })]);
  await f.clones.refresh();
  f.root.querySelector("[data-clone-cancel]").click();
  f.root.querySelector("[data-clone-retry]").click();
  f.root.querySelector("[data-clone-remove]").click();
  await new Promise((done) => setTimeout(done, 0));
  for (const call of [
    "POST /api/project-clones/site/cancel",
    "POST /api/project-clones/big/retry",
    "DELETE /api/project-clones/big"
  ])
    assert.ok(f.calls.includes(call), call);

  const heading = f.root.querySelector('[data-clone="big"] .project-heading');
  heading.dispatchEvent(new f.window.Event("contextmenu", { bubbles: true, cancelable: true }));
  const menu = globalThis.document.querySelector(".project-clone-menu");
  assert.deepEqual(
    [...menu.querySelectorAll("[data-clone-action]")].map((item) => item.dataset.cloneAction),
    ["retry", "remove"]
  );
});

test("a failed clone that cannot be retried offers only removal", async (t) => {
  const f = fixture(t);
  f.list([view("big", "failed", { retryable: false })]);
  await f.clones.refresh();
  assert.equal(f.root.querySelector("[data-clone-retry]"), null);
  assert.ok(f.root.querySelector("[data-clone-remove]"));
});

test("a refused retry says why once and announces no second failure", async (t) => {
  const f = fixture(t);
  f.list([view("big", "failed", { error: "early EOF", retryable: true })]);
  await f.clones.refresh();
  f.refuse("目标文件夹已存在，请先移走它再重试");
  f.root.querySelector("[data-clone-retry]").click();
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual(
    f.toasts.map((toast) => toast.message),
    ["目标文件夹已存在，请先移走它再重试"]
  );
});

test("a list read from before an accepted retry is no new failure; the retry's own is", async (t) => {
  const f = fixture(t);
  f.list([view("big", "failed", { error: "early EOF", retryable: true })]);
  await f.clones.refresh();
  f.root.querySelector("[data-clone-retry]").click();
  await new Promise((done) => setTimeout(done, 10));
  // The backend has not written the retry yet: the same failure, same time.
  await f.clones.refresh();
  assert.deepEqual(f.toasts, []);
  f.list([view("big", "failed", { error: "early EOF", retryable: true, updatedAt: "t2" })]);
  await f.clones.refresh();
  assert.deepEqual(
    f.toasts.map((toast) => toast.message),
    ["big 克隆失败"]
  );
});

test("an unreachable backend is reported once while the reads go on", async (t) => {
  const f = fixture(t);
  f.list([view("site", "cloning")]);
  await f.clones.refresh();
  f.offline(true);
  await f.clones.refresh();
  await f.clones.refresh();
  await f.clones.refresh();
  assert.deepEqual(
    f.toasts.map((toast) => toast.message),
    ["后端连接中断"]
  );
});

test("clones of the computer that was left are not listed on the next one", async (t) => {
  let at = "backend-a";
  let gate;
  const f = fixture(t, { backend: () => at, hold: () => gate?.promise });
  f.list([view("site", "cloning")]);
  await f.clones.refresh();
  assert.match(f.root.innerHTML, /site/);
  // Left while its list was being read.
  gate = Promise.withResolvers();
  const reading = f.clones.refresh();
  f.clones.reset();
  at = "backend-b";
  assert.equal(f.clones.markup(), "");
  gate.resolve();
  gate = undefined;
  await reading;
  assert.equal(f.clones.markup(), "");
});

test("a clone that ends as its computer is left is not told of on the next one", async (t) => {
  let at = "backend-a";
  const listed = Promise.withResolvers();
  const f = fixture(t, { backend: () => at, listing: () => listed.promise });
  f.list([view("done", "cloning"), view("still", "cloning")]);
  await f.clones.refresh();
  f.list([view("done", "completed", { project: { projectId: "p" } }), view("still", "cloning")]);
  const reading = f.clones.refresh();
  await new Promise((done) => setTimeout(done, 10));
  f.clones.reset();
  at = "backend-b";
  listed.resolve();
  await reading;
  assert.equal(f.clones.markup(), "");
  assert.deepEqual(f.toasts, []);
});
