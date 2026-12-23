import assert from "node:assert/strict";
import { test } from "node:test";
import { createObserveData } from "../web/assets/controllers/observe-data.js";

function project(projectId, projectName) {
  return { projectId, projectName, updatedAt: "2026-11-10T00:00:00.000Z" };
}

function localProvider({ projects, tasks, requirements = {}, status = "online" }) {
  return {
    origin: "http://127.0.0.1:3880",
    name: "本机",
    role: "internal",
    status: () => status,
    snapshot: () => ({ projects, tasks }),
    request: async (path) => {
      const match = path.match(/^\/api\/projects\/([^/]+)\/ledger(?:\?.*)?$/);
      if (match) return { requirements: requirements[decodeURIComponent(match[1])] ?? [] };
      throw new Error(`unexpected local read: ${path}`);
    }
  };
}

test("the local node follows the page's own connection and snapshot without a second event channel", async () => {
  let status = "offline";
  let tasks = [];
  const port = createObserveData({
    local: {
      ...localProvider({ projects: [project("pl", "本机项目")], tasks: [] }),
      status: () => status,
      snapshot: () => ({ projects: [project("pl", "本机项目")], tasks })
    }
  });
  port.start();
  assert.equal(port.statusOf("http://127.0.0.1:3880"), "offline");
  assert.equal(port.scoped().projects.length, 0);

  status = "online";
  tasks = [{ taskId: "tl", projectId: "pl", status: "running", title: "本机需求" }];
  port.localChanged();
  assert.equal(port.statusOf("http://127.0.0.1:3880"), "online");
  assert.equal(port.counts().runs, 1);
  assert.equal(port.nodes().filter((entry) => entry.local).length, 1);
  port.dispose();
});

test("read-only requests stay on the selected origin", async () => {
  const reads = [];
  const local = {
    ...localProvider({ projects: [], tasks: [] }),
    request(path, options) {
      reads.push({ path, headers: options.headers });
    }
  };
  const port = createObserveData({ local });
  port.start();
  const other = "http://127.0.0.1:4002";
  await assert.rejects(port.read(other, "/api/tasks"), /未知节点/);
  await assert.rejects(port.read(local.origin, other + "/api/tasks"), /相对路径/);
  await assert.rejects(port.read(local.origin, "//127.0.0.1:4002/api/tasks"), /相对路径/);
  assert.deepEqual(reads, []);
  await port.read(local.origin, "/api/projects/pl/developments");
  assert.deepEqual(reads, [
    { path: "/api/projects/pl/developments", headers: { "x-formicand-read-only": "1" } }
  ]);
  port.dispose();
});

test("a slow read of the requirements does not undo a later one", async () => {
  const reads = [];
  const port = createObserveData({
    local: {
      ...localProvider({ projects: [project("pl", "本机项目")], tasks: [] }),
      request: () => new Promise((done) => reads.push(done))
    }
  });
  port.start();
  port.localChanged();
  const again = port.refreshRequirements();
  assert.equal(reads.length, 2);
  const requirement = (title) => ({ requirements: [{ requirementId: "r1", title, status: "open" }] });
  reads[1](requirement("新的"));
  await again;
  reads[0](requirement("旧的"));
  await new Promise((done) => setImmediate(done));
  assert.match(JSON.stringify(port.scoped().requirements), /新的/);
  assert.doesNotMatch(JSON.stringify(port.scoped().requirements), /旧的/);
  port.dispose();
});
