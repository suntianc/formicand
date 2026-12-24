import assert from "node:assert/strict";
import { test } from "node:test";
import { createObserveData } from "../web/assets/controllers/observe-data.js";

function project(projectId, projectName) {
  return { projectId, projectName, updatedAt: "2026-11-10T00:00:00.000Z" };
}

const HERE = "http://127.0.0.1:3880";
const OFFICE = "/personal-agent/computers/bbbb-0000-0000-0002";

function computer({ origin = HERE, projects = [], tasks = [], requirements = {}, ...rest }) {
  return {
    origin,
    name: "本机",
    local: origin === HERE,
    status: "online",
    snapshot: { projects, tasks },
    request: async (path) => {
      const match = path.match(/^\/api\/projects\/([^/]+)\/ledger(?:\?.*)?$/);
      if (match) return { requirements: requirements[decodeURIComponent(match[1])] ?? [] };
      throw new Error(`unexpected read: ${path}`);
    },
    ...rest
  };
}
const requirement = (requirementId, title = requirementId) => ({ requirementId, title, status: "open" });
const settled = () => new Promise((done) => setImmediate(done));

test("a computer shows its projects once it is connected", () => {
  let here = computer({ projects: [project("pl", "本机项目")], status: "offline" });
  const port = createObserveData({ sources: () => [here] });
  port.start();
  assert.equal(port.statusOf(HERE), "offline");
  assert.equal(port.scoped().projects.length, 0);

  const tasks = [{ taskId: "tl", projectId: "pl", status: "running", title: "本机需求" }];
  here = computer({ projects: [project("pl", "本机项目")], tasks });
  port.changed();
  assert.equal(port.statusOf(HERE), "online");
  assert.equal(port.counts().runs, 1);
  port.dispose();
});

test("every computer is observed together, and one going away leaves the others", async () => {
  const here = computer({
    projects: [project("pl", "官网")],
    tasks: [{ taskId: "tl", projectId: "pl", status: "running" }],
    requirements: { pl: [requirement("r1")] }
  });
  let office = computer({
    origin: OFFICE,
    name: "公司电脑",
    projects: [project("po", "官网")],
    tasks: [{ taskId: "to", projectId: "po", status: "waiting" }],
    requirements: { po: [requirement("r2"), requirement("r3")] }
  });
  let sources = [here, office];
  const port = createObserveData({ sources: () => sources });
  port.start();
  await settled();
  assert.deepEqual(
    port.nodes().map(({ name, status }) => [name, status]),
    [
      ["本机", "online"],
      ["公司电脑", "online"]
    ]
  );
  assert.deepEqual(
    port.scoped().requirements.map(({ requirementId, origin }) => [requirementId, origin]),
    [
      ["r1", HERE],
      ["r2", OFFICE],
      ["r3", OFFICE]
    ]
  );
  assert.equal(port.counts().runs, 2);
  assert.equal(port.counts({ nodeOrigin: OFFICE, projectId: "" }).requirements, 2);

  office = { ...office, status: "offline" };
  sources = [here, office];
  port.changed();
  assert.equal(port.counts().requirements, 1);
  assert.ok(port.nodes()[1].lastSeen);

  sources = [here];
  port.changed();
  assert.equal(port.nodes().length, 1);
  assert.equal(port.statusOf(OFFICE), "absent");
  port.dispose();
});

test("a computer that comes back has its requirements read again", async () => {
  let rows = [requirement("r1")];
  let status = "online";
  const port = createObserveData({
    sources: () => [
      computer({
        origin: OFFICE,
        projects: [project("po", "官网")],
        status,
        request: async () => ({ requirements: rows })
      })
    ]
  });
  port.start();
  await settled();
  assert.equal(port.counts().requirements, 1);
  status = "offline";
  port.changed();
  rows = [requirement("r1"), requirement("r2")];
  status = "online";
  port.changed();
  await settled();
  assert.equal(port.counts().requirements, 2);
  port.dispose();
});

test("reads carry the read-only mark and stay on the computer they name", async () => {
  const reads = [];
  const asked = (origin) =>
    computer({ origin, request: (path, options) => reads.push([origin, path, options.headers]) });
  const port = createObserveData({ sources: () => [asked(HERE), asked(OFFICE)] });
  port.start();
  await assert.rejects(port.read("http://127.0.0.1:4002", "/api/tasks"), /未知节点/);
  await assert.rejects(port.read(HERE, "http://127.0.0.1:4002/api/tasks"), /相对路径/);
  await assert.rejects(port.read(HERE, "//127.0.0.1:4002/api/tasks"), /相对路径/);
  assert.deepEqual(reads, []);
  await port.read(OFFICE, "/api/projects/pl/developments");
  assert.deepEqual(reads, [[OFFICE, "/api/projects/pl/developments", { "x-formicand-read-only": "1" }]]);
  port.dispose();
});

test("a slow read of the requirements does not undo a later one", async () => {
  const reads = [];
  const here = computer({
    projects: [project("pl", "本机项目")],
    request: () => new Promise((done) => reads.push(done))
  });
  const port = createObserveData({ sources: () => [here] });
  port.start();
  port.changed();
  const again = port.refreshRequirements(HERE);
  assert.equal(reads.length, 2);
  reads[1]({ requirements: [requirement("r1", "新的")] });
  await again;
  reads[0]({ requirements: [requirement("r1", "旧的")] });
  await settled();
  assert.deepEqual(
    port.scoped().requirements.map(({ title }) => title),
    ["新的"]
  );
  port.dispose();
});

test("a computer still answering is not asked for its requirements again", async () => {
  const reads = [];
  const here = computer({
    projects: [project("pl", "本机项目")],
    request: () => new Promise((done) => reads.push(done))
  });
  const port = createObserveData({ sources: () => [here] });
  port.start();
  void port.refreshRequirements();
  void port.refreshRequirements();
  assert.equal(reads.length, 1);
  reads[0]({ requirements: [requirement("r1")] });
  await settled();
  assert.equal(port.counts().requirements, 1);
  void port.refreshRequirements();
  assert.equal(reads.length, 2);
  port.dispose();
});

test("a computer with many projects is asked a few things at a time", async () => {
  let asking = 0;
  let most = 0;
  const port = createObserveData({
    sources: () => [
      computer({
        origin: OFFICE,
        request: async (path) => {
          most = Math.max(most, (asking += 1));
          await settled();
          asking -= 1;
          if (path.endsWith("/7")) throw new Error("读不到");
          return path;
        }
      })
    ]
  });
  port.start();
  const answers = await Promise.allSettled(
    Array.from({ length: 100 }, (_, index) => port.read(OFFICE, `/api/tasks/${index}`))
  );
  assert.equal(answers.filter(({ status }) => status === "fulfilled").length, 99);
  // A link between two computers carries 64 at once, the work done there included.
  assert.ok(most <= 16, `${most} at once`);
  port.dispose();
});

test("what the person sends does not wait behind the reads of a computer that does not answer", async () => {
  const asked = [];
  const port = createObserveData({
    sources: () => [
      computer({
        origin: OFFICE,
        request: (path) => {
          asked.push(path);
          return path.endsWith("/board") ? Promise.resolve("published") : new Promise(() => {});
        }
      })
    ]
  });
  port.start();
  for (let index = 0; index < 40; index += 1) void port.read(OFFICE, `/api/tasks/${index}`);
  assert.equal(await port.send(OFFICE, "/api/projects/po/board", { method: "POST" }), "published");
  assert.ok(asked.length < 40);
  port.dispose();
});
