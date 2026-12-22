import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { passToComputer } from "../dist/agent/computers.js";
import { linkRequest } from "../dist/src/kit/link/http.js";
import { dialLink, STREAM_WINDOW } from "../dist/src/kit/link/link.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureBackend, fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { control, keyPair, queenSide, startQueen, waitFor } from "./fixtures/queen.mjs";

const require = createRequire(import.meta.url);
const { createAgentNode } = require("../desktop/agent-node.cjs");
const { createPersonalAgentHost } = require("../desktop/personal-agent.cjs");

const unix = process.platform !== "win32";

test(
  "one computer's window works in another computer through Queen, as if it were there",
  { skip: !unix },
  async (t) => {
    const root = await mkdtemp("/tmp/fw-");
    const home = join(root, "home");
    await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
    await chmod(join(root, "tailscale"), 0o755);
    const queen = await startQueen({
      ...process.env,
      PATH: `${root}:/usr/bin:/bin`,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
    });
    const dashboard = await startDashboard();
    const desktop = (name, backend) =>
      createPersonalAgentHost({
        userData: join(root, name),
        appRoot: process.cwd(),
        storage: {
          isEncryptionAvailable: () => Promise.resolve(true),
          encryptString: (text) => Promise.resolve(Buffer.from(text)),
          decryptString: (bytes) => Promise.resolve(bytes.toString()),
          getSelectedStorageBackend: () => "basic_text"
        },
        hostname: () => name,
        agentHome: home,
        node: createAgentNode({ getBackend: () => backend })
      });
    const here = desktop("Here", undefined);
    const there = desktop("There", {
      url: dashboard.base,
      token: fixtureBackend(dashboard.base).token
    });
    t.after(async () => {
      here.close();
      there.close();
      await queen.stop();
      await dashboard.stop();
      await rm(root, { recursive: true, force: true });
    });
    await here.pairLocal();
    await there.pairLocal();
    const { devices } = await control(home, "/devices");
    assert.deepEqual(
      devices.map(({ name, online, controllable }) => [name, online, controllable]),
      [
        ["Here", true, true],
        ["There", true, true]
      ]
    );
    const idOf = (name) => devices.find((device) => device.name === name).id;
    const ask = (path, init) => {
      const url = new URL(`http://127.0.0.1/personal-agent/computers/${idOf("There")}${path}`);
      return here.forward(new Request(url, init), url);
    };

    // The same answers its own window gets, from the same backend.
    const direct = await (await fixtureFetch(`${dashboard.base}/api/tasks`)).json();
    const listed = await (await ask("/api/tasks")).json();
    assert.deepEqual(
      listed.projects.map((project) => project.projectId),
      direct.projects.map((project) => project.projectId)
    );
    const identity = await (await ask("/api/backend")).json();
    assert.match(identity.backendId, /^backend_/);
    assert.equal(typeof identity.protocol.version, "string");

    // A file arrives whole, and comes back the same.
    const bytes = Buffer.alloc(3 * STREAM_WINDOW + 17, "a");
    const uploaded = await ask("/api/uploads?name=big.txt", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes
    });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const { uploadId } = await uploaded.json();
    const kept = await ask(`/api/uploads/${uploadId}`);
    assert.match(kept.headers.get("content-disposition"), /big\.txt/);
    assert.ok(Buffer.from(await kept.arrayBuffer()).equals(bytes));

    // Events come as they happen, and leaving ends the stream there too.
    const { cursor } = await (await ask("/api/events/snapshot")).json();
    const stream = await ask(`/api/events/stream?cursor=${cursor}`, {
      headers: { accept: "text/event-stream" }
    });
    assert.match(stream.headers.get("content-type"), /event-stream/);
    const reader = stream.body.getReader();
    const { projectId } = listed.projects[0];
    const renamed = await ask(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectName: "从另一台改的名" })
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    let heard = "";
    while (!heard.includes("从另一台改的名")) heard += Buffer.from((await reader.read()).value).toString();
    await reader.cancel();

    // What the backend refuses is refused in its own words.
    const missing = await fixtureFetch(`${dashboard.base}/api/projects/no-such-project`, {
      method: "DELETE"
    });
    const refused = await ask("/api/projects/no-such-project", { method: "DELETE" });
    assert.ok(missing.status >= 400);
    assert.deepEqual([refused.status, await refused.json()], [missing.status, await missing.json()]);
    // Nothing outside its interface, whatever the path is dressed as.
    for (const path of ["/", "/index.html", "/apix/tasks", "/api/../index.html"])
      assert.equal((await ask(path)).status, 404, path);
    // Queen's own tools use her local channel, and it does not lead here.
    assert.equal((await control(home, `/computers/${idOf("There")}/api/tasks`)).error, "没有这个接口");
    // This computer's backend is not ready, so the other one hears that.
    const back = new URL(`http://127.0.0.1/personal-agent/computers/${idOf("Here")}/api/tasks`);
    assert.equal((await there.forward(new Request(back), back)).status, 503);

    there.close();
    await waitFor(
      async () => !(await control(home, "/devices")).devices.find(({ name }) => name === "There").online,
      "offline"
    );
    const away = await ask("/api/tasks");
    assert.equal(away.status, 502);
    assert.deepEqual(await away.json(), { error: "这台电脑不在线", code: "computer_offline" });
  }
);

test("a window's requests keep to this computer's own interface and carry no session of theirs", async (t) => {
  const seen = [];
  const backend = createHttpServer((request, response) => {
    seen.push([request.method, request.url, request.headers]);
    if (request.url === "/api/hang") return;
    response.writeHead(200, { "content-type": "text/plain", "x-inner": "1" }).end("ok");
  });
  await new Promise((done) => backend.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${backend.address().port}`;
  const node = createAgentNode({ getBackend: () => ({ url, token: "mine" }) });
  const door = createServer((socket) => node.serve(socket));
  await new Promise((done) => door.listen(0, "127.0.0.1", done));
  t.after(() => {
    node.close();
    door.close();
    backend.closeAllConnections();
    backend.close();
  });
  const { request } = await import("node:http");
  const ask = (path, headers = {}) =>
    new Promise((done, fail) => {
      const outgoing = request(
        { host: "127.0.0.1", port: door.address().port, path, agent: false, headers },
        (response) => {
          response.resume();
          response.once("end", () => done(response));
        }
      );
      outgoing.once("error", fail);
      outgoing.end();
      if (path === "/window/api/hang") setTimeout(() => outgoing.destroy(), 100);
    });
  const answer = await ask("/window/api/tasks?a=1", {
    "x-formicand-token": "theirs",
    cookie: "a=b",
    origin: "http://evil.example",
    "x-formicand-history": "h",
    // Observing must not set work going there: the backend hears that this is only a look.
    "x-formicand-read-only": "1"
  });
  assert.equal(answer.statusCode, 200);
  const [[method, path, headers]] = seen;
  assert.deepEqual([method, path], ["GET", "/api/tasks?a=1"]);
  assert.equal(headers["x-formicand-token"], "mine");
  assert.equal(headers["x-formicand-history"], "h");
  assert.equal(headers["x-formicand-read-only"], "1");
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.origin, undefined);
  for (const wrong of [
    "/window/tasks",
    "/window//evil.example/api/tasks",
    "/window/\\evil.example/api/tasks",
    "/window/api/../index.html",
    "/window/%2e%2e/api"
  ])
    assert.equal((await ask(wrong)).statusCode, 404, wrong);
  assert.equal(seen.length, 1);
  // Whoever asked has gone: the backend is not left answering.
  const left = new Promise((done) =>
    backend.once("request", (_request, response) => response.once("close", done))
  );
  await assert.rejects(ask("/window/api/hang"));
  await left;
});

test("what one computer's page says in headers reaches the other's backend, and a broken way is named", async (t) => {
  const queen = await queenSide(t);
  queen.http.removeAllListeners("request");
  queen.http.on("request", (request, response) => void passToComputer(queen.links, request, response));
  let seen;
  const window = createHttpServer((request, response) => {
    seen = request.headers;
    if (request.method === "POST") return there.client.close();
    response.end("{}");
  });
  const there = await queen.connect({ name: "There", serve: (stream) => window.emit("connection", stream) });
  const asker = await queen.connect({ name: "Here", serve: () => {} });
  const ask = (init) => asker.client.exchange({ path: `/computers/${there.id}/api/tasks`, ...init });
  const answered = await ask({
    headers: {
      "x-formicand-read-only": "1",
      "x-formicand-history": "h",
      "x-formicand-detail-revision": "r",
      "x-formicand-token": "theirs"
    }
  });
  answered.body.resume();
  assert.equal(answered.status, 200);
  assert.deepEqual(
    ["read-only", "history", "detail-revision", "token"].map((name) => seen[`x-formicand-${name}`]),
    ["1", "h", "r", undefined]
  );
  // It arrived and the computer went before it answered: the page is told it cannot know.
  const lost = await ask({ method: "POST", body: Buffer.from("{}") });
  let text = "";
  for await (const chunk of lost.body.setEncoding("utf8")) text += chunk;
  assert.deepEqual([lost.status, JSON.parse(text).code], [502, "computer_unreachable"]);
});

test("a slow reader holds its sender back instead of the link", async (t) => {
  const queen = await queenSide(t);
  const total = 12 * 1024 * 1024;
  const { id } = await queen.connect({
    name: "Mac",
    serve: (stream) => {
      stream.on("error", () => {});
      stream.once("data", () => stream.end(Buffer.alloc(total)));
    }
  });
  const { link } = queen.links.linkOf(id);
  assert.equal(link.flow, true);
  const stream = link.openStream();
  stream.pause();
  stream.write("go");
  await waitFor(() => stream.readableLength > 0, "the first bytes");
  await delay(300);
  // No more came than the window, and the link still answers others.
  assert.ok(stream.readableLength <= STREAM_WINDOW, `${stream.readableLength} waiting`);
  assert.equal(link.closed, false);
  let received = 0;
  for await (const chunk of stream) received += chunk.length;
  assert.equal(received, total);

  // The same the other way, for a file being sent.
  let taken = 0;
  let slow;
  queen.http.removeAllListeners("request");
  const client = await queen.connect({ name: "Sender", serve: () => {} });
  queen.http.on("request", (request, response) => {
    slow = request;
    setTimeout(async () => {
      for await (const chunk of request) taken += chunk.length;
      response.end(String(taken));
    }, 300);
  });
  const answer = await client.client.exchange({ method: "POST", path: "/f", body: Buffer.alloc(total) });
  assert.ok(slow);
  let text = "";
  for await (const chunk of answer.body.setEncoding("utf8")) text += chunk;
  assert.equal(text, String(total));
});

test("a computer that is away or too old is named, and an old one still serves Queen", async (t) => {
  const queen = await queenSide(t);
  queen.http.removeAllListeners("request");
  queen.http.on("request", (request, response) => void passToComputer(queen.links, request, response));
  const asker = await queen.connect({ name: "Asker", serve: () => {} });
  const ask = async (id) => {
    const answer = await asker.client.exchange({ path: `/computers/${id}/api/tasks` });
    let text = "";
    for await (const chunk of answer.body.setEncoding("utf8")) text += chunk;
    return { status: answer.status, ...JSON.parse(text) };
  };
  assert.equal((await ask("0000-0000-0000-0000")).code, "computer_offline");
  const device = keyPair();
  const { id } = await queen.devices.add(device.raw, "Old");
  const { link } = await dialLink({
    host: "127.0.0.1",
    port: queen.links.port,
    agentKey: queen.key.raw,
    deviceKey: device.privateKey,
    hello: { name: "Old", node: 1, flow: false }
  });
  t.after(() => link.close());
  const http = createHttpServer((_request, response) => response.end("{}"));
  link.on("stream", (stream) => http.emit("connection", stream));
  await waitFor(() => queen.links.linkOf(id), "linked");
  assert.equal((await ask(id)).code, "computer_outdated");
  assert.equal((await linkRequest(queen.links.linkOf(id).link, { path: "/node/projects" })).status, 200);
});

test("a computer that went to sleep is asked, then let go; one that only idles stays", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
  const queen = await queenSide(t);
  const { id } = await queen.connect({ name: "Mac", serve: () => {} });
  const { link } = queen.links.linkOf(id);
  for (let minute = 0; minute < 4; minute += 1) {
    t.mock.timers.tick(15_000);
    await delay(30);
  }
  assert.equal(link.closed, false);
  // Asleep: the socket stays open and nothing answers.
  link.socket.removeAllListeners("data");
  const closed = new Promise((done) => link.once("close", done));
  for (let tries = 0; tries < 4; tries += 1) {
    t.mock.timers.tick(15_000);
    await delay(10);
  }
  assert.match((await closed).message, /没有回应/);
  assert.equal(queen.links.linkOf(id), undefined);
});
