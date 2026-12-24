import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { applyCatalogRecord } from "../web/assets/controllers/catalog-records.js";
import { createComputers, LOCAL } from "../web/assets/controllers/computers.js";
import {
  computerBaseUrl,
  createManagementClient,
  normalizeBackendUrl,
  REQUIRED_CAPABILITIES
} from "../web/assets/controllers/management-client.js";
import { tabsOf } from "../web/assets/controllers/computer-tabs.js";
import { createLiquidDock, DOCK_STEP, giveWay } from "../web/assets/ui/liquid-dock.js";

const HERE = "aaaa-0000-0000-0001";
const OFFICE = "bbbb-0000-0000-0002";
const device = (id, name, extra) => ({ id, name, online: true, controllable: true, ...extra });
/** What the desktop host says of this computer and the others. */
const from = (...others) => ({ known: true, id: HERE, name: "MacBook Pro", others });

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
}

function setup({ storage = memoryStorage(), enter = async () => true, reach, ...options } = {}) {
  const entered = [];
  const toasts = [];
  const asked = [];
  const computers = createComputers({
    storage,
    transportHeaders: {},
    retryMs: 5,
    current: () => ({ backendId: "backend_shown", projects: [], tasks: [] }),
    isUnread: () => false,
    createNotices: () => ({ snapshot() {}, event() {} }),
    // Nothing answers in these tests; each attempt is only counted.
    reach:
      reach ??
      (async ({ baseUrl }) => {
        asked.push(baseUrl);
        throw new Error("no backend here");
      }),
    enter: async (input) => {
      entered.push(input);
      return enter(input);
    },
    showToast: (text) => toasts.push(text),
    ...options
  });
  return { computers, entered, toasts, asked, storage };
}

test("the list is this computer first, then the others Queen knows, and one computer is not many", async (t) => {
  const { computers } = setup();
  t.after(() => computers.dispose());
  assert.equal(computers.many(), false);
  assert.deepEqual(
    computers.list().map(({ id, local, shown }) => [id, local, shown]),
    [[LOCAL, true, true]]
  );
  computers.adopt(from(device(OFFICE, "公司电脑")));
  assert.equal(computers.many(), true);
  assert.deepEqual(
    computers.list().map(({ id, name, online }) => [id, name, online]),
    [
      [LOCAL, "MacBook Pro", true],
      [OFFICE, "公司电脑", true]
    ]
  );
});

test("the others are remembered for the next start, until the desktop has read who they are", (t) => {
  const { computers, storage } = setup();
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));

  const next = setup({ storage });
  t.after(() => next.computers.dispose());
  assert.deepEqual(
    next.computers.list().map(({ name, online }) => [name, online]),
    [
      ["MacBook Pro", true],
      ["公司电脑", false]
    ]
  );
  next.computers.adopt({ known: false, id: null, name: "MacBook Pro", others: [] });
  assert.equal(next.computers.many(), true, "nothing is known yet");
  next.computers.adopt(from());
  const last = setup({ storage });
  t.after(() => last.computers.dispose());
  assert.equal(last.computers.many(), false, "no longer paired, no longer remembered");

  const broken = setup({ storage: memoryStorage({ "formicand.computers.v1": "{not json" }) });
  t.after(() => broken.computers.dispose());
  assert.equal(broken.computers.many(), false);
});

test("only a computer that can be worked in is entered", async (t) => {
  let free = false;
  const { computers, entered, toasts } = setup({ canLeave: () => free });
  t.after(() => computers.dispose());
  const say = (extra) => computers.adopt(from(device(OFFICE, "公司电脑", extra)));
  for (const [extra, told] of [
    [{ online: false, controllable: false }, /不在线/],
    [{ controllable: false, problem: "outdated" }, /版本太旧/],
    [{ controllable: false, problem: "unreachable" }, /防火墙/]
  ]) {
    say(extra);
    assert.equal(await computers.show(OFFICE), false);
    assert.match(toasts.at(-1), told);
  }
  say();
  assert.equal(await computers.show(OFFICE), false, "something is still being sent");
  assert.equal(await computers.show("cccc-0000-0000-0003"), false);
  assert.equal(entered.length, 0);
  assert.equal(toasts.length, 3);
  free = true;
  assert.equal(await computers.show(OFFICE, { taskId: "task-1" }), true);
  assert.equal(entered[0].baseUrl, computerBaseUrl(OFFICE));
  assert.equal(entered[0].taskId, "task-1");
  assert.equal(computers.shown().id, OFFICE);
  assert.equal(await computers.show(OFFICE), true, "already there");
  assert.equal(entered.length, 1);
});

test("a later choice wins over a move still under way", async (t) => {
  const gates = [];
  const { computers } = setup({ enter: () => new Promise((done) => gates.push(done)) });
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));
  const there = computers.show(OFFICE);
  const back = computers.show(LOCAL);
  gates[1](true);
  assert.equal(await back, true);
  gates[0](true);
  assert.equal(await there, false);
  assert.equal(computers.isLocal(), true);
});

test("asking again for a computer on its way waits for it, and one never reached is tried again", async (t) => {
  const gates = [];
  let reached = false;
  const { computers, entered } = setup({
    enter: () => new Promise((done) => gates.push(done)),
    current: () => (reached ? { backendId: "backend_office", projects: [], tasks: [] } : undefined)
  });
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));
  const first = computers.show(OFFICE);
  const second = computers.show(OFFICE, { taskId: "task-1" });
  gates[0](false);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(entered.length, 1);
  const again = computers.show(OFFICE, { taskId: "task-1" });
  assert.equal(entered.at(-1).taskId, "task-1");
  reached = true;
  gates[1](true);
  assert.equal(await again, true);
  assert.equal(await computers.show(OFFICE), true);
  assert.equal(entered.length, 2);
});

test("the computer worked in is left once Queen no longer has it, and entered again when it returns", async (t) => {
  const { computers, entered, toasts } = setup();
  t.after(() => computers.dispose());
  const say = (...others) => computers.adopt(from(...others));
  say(device(OFFICE, "公司电脑"));
  await computers.show(OFFICE);
  say(device(OFFICE, "公司电脑", { online: false, controllable: false }));
  say(device(OFFICE, "公司电脑"));
  assert.deepEqual(
    entered.map(({ again }) => Boolean(again)),
    [false, true]
  );
  say();
  await delay(1);
  assert.equal(computers.isLocal(), true);
  assert.equal(entered.at(-1).baseUrl, "");
  assert.match(toasts.at(-1), /公司电脑/);
});

test("a computer that is back is entered again only once it can be worked in", async (t) => {
  const { computers, entered } = setup();
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));
  await computers.show(OFFICE);
  // Queen sees it before the two are linked again.
  for (const extra of [
    { online: false, controllable: false },
    { controllable: false, problem: "unreachable" },
    { controllable: false }
  ])
    computers.adopt(from(device(OFFICE, "公司电脑", extra)));
  assert.equal(entered.length, 1);
  computers.adopt(from(device(OFFICE, "公司电脑")));
  assert.deepEqual([entered.length, entered.at(-1).again], [2, true]);
});

test("computers that are gone are no longer followed, also while the page is on its way back", async (t) => {
  const HOME = "cccc-0000-0000-0003";
  const { computers, asked } = setup({
    enter: ({ computer }) => (computer.local ? new Promise(() => {}) : true)
  });
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑"), device(HOME, "家里的电脑")));
  await computers.show(OFFICE);
  await delay(20);
  assert.ok(asked.includes(computerBaseUrl(HOME)));
  // Unpaired: nothing is left to follow, though this computer's own page is still being entered.
  computers.adopt(from());
  asked.length = 0;
  await delay(30);
  assert.deepEqual(asked, []);
  assert.equal(computers.lists(OFFICE), undefined);
});

test("which system a computer runs is asked again until Queen can say", async (t) => {
  const answers = [undefined, "windows"];
  let times = 0;
  const { computers, storage } = setup({ readSystem: async () => answers[times++] });
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));
  await delay(1);
  assert.equal(computers.list()[1].system, undefined);
  computers.learnSystems();
  await delay(1);
  assert.equal(computers.list()[1].system, "windows");
  computers.learnSystems();
  await delay(1);
  assert.equal(times, 2);
  assert.match(storage.getItem("formicand.computers.v1"), /windows/);
});

test("a computer out of view is asked again until it answers, and no longer once it is gone", async (t) => {
  const { computers, asked } = setup();
  t.after(() => computers.dispose());
  computers.adopt(from(device(OFFICE, "公司电脑")));
  await delay(60);
  assert.ok(asked.length >= 3, `asked ${asked.length} times`);
  assert.ok(asked.every((baseUrl) => baseUrl === computerBaseUrl(OFFICE)));
  computers.adopt(from());
  const settled = asked.length;
  await delay(60);
  assert.equal(asked.length, settled);
});

test("another computer's path is a backend address; any other path is not", () => {
  assert.equal(normalizeBackendUrl(computerBaseUrl(OFFICE)), `/personal-agent/computers/${OFFICE}`);
  for (const path of [
    "/personal-agent/computers/office",
    "/personal-agent",
    `${computerBaseUrl(OFFICE)}/api`,
    "//evil"
  ])
    assert.throws(() => normalizeBackendUrl(path), /http:\/\//);
});

test("a change lost on the way to another computer is asked after, not made twice", async (t) => {
  const asked = [];
  const reply = (status, value) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  let kept = true;
  const client = createManagementClient({
    hostManagedSession: true,
    storage: memoryStorage(),
    authorizeSession: async () => ({
      session: { sessionId: "s" },
      backend: { backendId: "backend_office" },
      protocol: { version: "1.0", minClientVersion: "1.0", capabilities: REQUIRED_CAPABILITIES }
    }),
    fetch: async (url, { method = "GET", body } = {}) => {
      const path = String(url).slice(computerBaseUrl(OFFICE).length);
      if (path.startsWith("/api/operations/")) {
        asked.push("receipt");
        return kept ? reply(200, { body: { taskId: "forked" } }) : reply(404, { code: "operation_unknown" });
      }
      if (method === "POST") {
        asked.push(JSON.parse(body).operationId);
        return asked.length > 1 && !kept
          ? reply(200, { taskId: "second" })
          : reply(502, { error: "连不上这台电脑", code: "computer_unreachable" });
      }
      return reply(502, { error: "这台电脑不在线", code: "computer_offline" });
    }
  });
  t.after(() => client.disconnect?.());
  assert.equal((await client.connect({ baseUrl: computerBaseUrl(OFFICE) })).status, "connected");
  assert.deepEqual(await client.command("/api/tasks/a/fork", {}), { taskId: "forked" });
  assert.equal(asked.length, 2);
  // Never accepted: the same operation goes again.
  kept = false;
  asked.length = 0;
  assert.deepEqual(await client.command("/api/tasks/a/fork", {}), { taskId: "second" });
  assert.deepEqual([asked[1], asked[2]], ["receipt", asked[0]]);
});

/** A client whose backends say who they are; `answer` decides everything else that is sent. */
function officeClient({ answer = () => undefined, authorize } = {}) {
  const sent = [];
  const reply = (status, value) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const welcome = (baseUrl) => ({
    session: { sessionId: baseUrl || "self" },
    backend: { backendId: baseUrl ? "backend_office" : "backend_home" },
    protocol: { version: "1.0", minClientVersion: "1.0", capabilities: REQUIRED_CAPABILITIES }
  });
  const client = createManagementClient({
    hostManagedSession: true,
    storage: memoryStorage(),
    authorizeSession: async (input) => (await authorize?.(input)) ?? welcome(input.baseUrl),
    fetch: async (url, { method = "GET" } = {}) => {
      const office = String(url).startsWith(computerBaseUrl(OFFICE));
      const path = office
        ? String(url).slice(computerBaseUrl(OFFICE).length)
        : new URL(url, "http://home").pathname;
      if (!path.startsWith("/api/events")) sent.push(`${office ? "office" : "home"} ${method} ${path}`);
      return (await answer({ office, method, path, reply })) ?? reply(502, { code: "computer_offline" });
    }
  });
  return { client, sent, welcome };
}

test("a change whose answer was lost is not made on the computer opened meanwhile", async (t) => {
  const lost = Promise.withResolvers();
  const { client, sent } = officeClient({
    answer: ({ method, reply }) => {
      if (method !== "POST") return undefined;
      lost.resolve();
      return reply(502, { error: "连不上这台电脑", code: "computer_unreachable" });
    }
  });
  t.after(() => client.disconnect?.());
  await client.connect({ baseUrl: computerBaseUrl(OFFICE) });
  const change = client.command("/api/tasks/a/fork", {});
  await lost.promise;
  // Between two askings for the receipt.
  await delay(50);
  await client.switchBackend({ baseUrl: "" });
  await assert.rejects(change, (error) => error.stale === true);
  assert.deepEqual(
    sent.filter((line) => line.startsWith("home") && /fork|operations/.test(line)),
    []
  );
});

test("a computer that fails to answer after the page left it does not take down the one on screen", async (t) => {
  const gate = Promise.withResolvers();
  const { client } = officeClient({
    authorize: ({ baseUrl }) => (baseUrl ? gate.promise : undefined)
  });
  t.after(() => client.disconnect?.());
  const there = client.connect({ baseUrl: computerBaseUrl(OFFICE) });
  assert.equal((await client.switchBackend({ baseUrl: "" })).status, "connected");
  gate.reject(new Error("联系不上这台电脑"));
  await there;
  const { status, backendId, error } = client.state();
  assert.deepEqual([status, backendId, error], ["connected", "backend_home", null]);
});

test("one catalog event changes only the lists it names", () => {
  const lists = {
    projects: [{ projectId: "p", projectName: "网站" }],
    tasks: [{ taskId: "a", projectId: "p" }]
  };
  const task = (type, objectId, payload) =>
    applyCatalogRecord(lists, { scope: "task", type, objectId, payload });
  assert.equal(task("task.changed", "b", { taskId: "b", projectId: "p" }), true);
  assert.deepEqual(
    lists.projects[0].tasks.map((entry) => entry.taskId),
    ["b", "a"]
  );
  assert.equal(task("task.changed", "a", { taskId: "a", projectId: "p", status: "running" }), true);
  assert.equal(lists.tasks[1].status, "running");
  assert.equal(task("task.deleted", "b"), true);
  assert.equal(task("task.changed", "c", {}), false, "an entry without its id is not one");
  const project = (type, payload) =>
    applyCatalogRecord(lists, { scope: "project", type, objectId: payload.projectId, payload });
  assert.equal(project("project.changed", { projectId: "p", projectName: "官网" }), true);
  assert.deepEqual([lists.projects[0].projectName, lists.projects[0].tasks.length], ["官网", 1]);
  assert.equal(project("project.deleted", { projectId: "missing" }), false);
  assert.equal(project("project.deleted", { projectId: "p" }), true);
  assert.equal(applyCatalogRecord(lists, { scope: "run", type: "run.changed", objectId: "r" }), false);
});

test("the sidebar's tabs always hold the computer on screen", () => {
  const all = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, shown: id === "e" }));
  const { tabs, rest } = tabsOf(all);
  assert.deepEqual(
    [tabs, rest].map((list) => list.map(({ id }) => id)),
    [
      ["a", "b", "c", "e"],
      ["d", "f"]
    ]
  );
  assert.equal(tabsOf(all.slice(0, 4)).rest.length, 0);
});

/** Let the bar move until it rests; answers the seconds it took. */
function rest(dock) {
  let frames = 0;
  while (dock.advance(1 / 60)) assert.ok((frames += 1) < 300, "the bar never comes to rest");
  return frames / 60;
}
const outlines = (dock) => dock.path().match(/M/g).length;

test("the second bar parts from the rail, stands beside its button and stays joined to it", () => {
  const dock = createLiquidDock();
  dock.place({ left: 38, top: 60, width: 46, height: 278, button: 176, ceiling: 56, floor: 800 });
  dock.setCount(4);
  assert.equal(dock.out, false);
  dock.setOpen(true);
  for (let frame = 0; frame < 90 && dock.advance(1 / 60); frame += 1)
    assert.equal(outlines(dock), 1, `the neck broke in frame ${frame}`);
  rest(dock);
  const buttons = dock.buttons();
  assert.ok(buttons.every(({ visible }) => visible === 1));
  assert.equal(buttons[1].y - buttons[0].y, DOCK_STEP);
  assert.equal((buttons[0].y + buttons[3].y) / 2, 60 + 176);
  dock.setOpen(false);
  rest(dock);
  assert.equal(dock.out, false);
});

test("a dragged rail leaves the second bar behind, however far it goes, and both come home", () => {
  const dock = createLiquidDock();
  dock.place({ left: 38, top: 60, width: 46, height: 278, button: 176, ceiling: 56, floor: 900 });
  dock.setCount(5);
  dock.setOpen(true);
  dock.settle();
  const home = dock.buttons();
  dock.hold(giveWay(400, 150));
  dock.moveTo(200);
  dock.advance(1 / 60);
  assert.ok(dock.shift > 60 && dock.shift < 150);
  assert.ok(dock.buttons()[2].y - home[2].y < 150, "it follows a moment later");
  for (let frame = 0; frame < 40; frame += 1) {
    dock.advance(1 / 60);
    assert.equal(outlines(dock), 1);
  }
  dock.release();
  rest(dock);
  assert.equal(dock.shift, 0);
  assert.ok(Math.abs(dock.buttons()[2].y - home[2].y - 200) < 0.01);
  assert.ok(Math.abs(dock.buttons()[2].x - home[2].x) < 0.01);
});

test("near the window's edges the second bar stays inside, and one more computer keeps it open", () => {
  const dock = createLiquidDock();
  dock.place({ left: 38, top: 60, width: 46, height: 278, button: 30, ceiling: 56, floor: 500 });
  dock.setCount(6);
  dock.setOpen(true);
  dock.settle();
  assert.ok(dock.buttons()[0].y >= 56 + 20);
  dock.setCount(7);
  assert.equal(dock.open, true);
  rest(dock);
  assert.equal(dock.buttons().length, 7);
});
