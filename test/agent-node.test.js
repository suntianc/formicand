import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Devices } from "../dist/agent/devices.js";
import { LinkServer } from "../dist/agent/link-server.js";
import { Nodes } from "../dist/agent/nodes.js";
import { PairingCodes } from "../dist/agent/pairing.js";
import { NODE_API } from "../dist/src/kit/link/api.js";
import { AgentClient } from "../dist/src/kit/link/client.js";
import { linkRequest } from "../dist/src/kit/link/http.js";
import { dialLink, MAX_STREAM_BUFFER, parseHello } from "../dist/src/kit/link/link.js";
import { rawPublicKey } from "../dist/src/kit/link/noise.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureBackend, fixtureFetch } from "./fixtures/backend-credentials.mjs";

const require = createRequire(import.meta.url);
const { createAgentNode } = require("../desktop/agent-node.cjs");
const { createPersonalAgentHost } = require("../desktop/personal-agent.cjs");

const cli = resolve("dist/agent/cli.js");
const unix = process.platform !== "win32";

async function waitFor(check, what) {
  for (let tries = 0; tries < 400; tries += 1) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`timed out: ${what}`);
}

function keyPair() {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, raw: rawPublicKey(privateKey) };
}

function startQueen(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((done) => child.once("exit", done));
  return new Promise((done, fail) => {
    let output = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动"))
        done({
          async stop() {
            child.kill("SIGTERM");
            await exited;
          }
        });
    });
    child.once("exit", (code) => fail(new Error(`serve exited with ${code}: ${output}`)));
  });
}

/** One JSON answer from Queen's local channel, as the brain's tools get it. */
function control(home, path) {
  return new Promise((done, fail) => {
    const outgoing = request({ socketPath: join(home, "agent.sock"), path }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      response.on("end", () => done(JSON.parse(text)));
    });
    outgoing.once("error", fail);
    outgoing.end();
  });
}

test(
  "a paired Formicand stays connected, tells Queen its projects and comes back after either side restarts",
  { skip: !unix },
  async (t) => {
    const root = await mkdtemp("/tmp/fn-");
    const home = join(root, "home");
    await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
    await chmod(join(root, "tailscale"), 0o755);
    const env = {
      ...process.env,
      PATH: `${root}:/usr/bin:/bin`,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
    };
    const dashboard = await startDashboard();
    let backend = { url: dashboard.base, token: fixtureBackend(dashboard.base).token };
    const desktop = () =>
      createPersonalAgentHost({
        userData: join(root, "desktop"),
        appRoot: process.cwd(),
        storage: {
          isEncryptionAvailable: () => Promise.resolve(true),
          encryptString: (text) => Promise.resolve(Buffer.from(text)),
          decryptString: (bytes) => Promise.resolve(bytes.toString()),
          getSelectedStorageBackend: () => "basic_text"
        },
        hostname: () => "Work Mac",
        agentHome: home,
        version: "9.8.7",
        node: createAgentNode({ getBackend: () => backend })
      });
    let host = desktop();
    let queen = await startQueen(env);
    t.after(async () => {
      host.close();
      await queen.stop();
      await dashboard.stop();
      await rm(root, { recursive: true, force: true });
    });
    // Nothing is paired yet, so there is nothing to connect to.
    await host.start();
    assert.deepEqual(await control(home, "/nodes"), { nodes: [] });

    await host.pairLocal();
    const listed = (await (await fixtureFetch(`${dashboard.base}/api/tasks`)).json()).projects;
    assert.ok(listed.length > 0);
    const [node] = (await control(home, "/nodes")).nodes;
    assert.equal(node.name, "Work Mac");
    assert.equal(node.online, true);
    assert.equal(node.version, "9.8.7");
    assert.deepEqual(
      node.projects,
      listed.map(({ projectId, projectName, projectDirectory }) => ({
        id: projectId,
        name: projectName,
        directory: projectDirectory
      }))
    );
    assert.equal((await control(home, "/devices")).devices[0].online, true);
    // A page that follows Queen's events hears the devices first, whatever it missed.
    const eventsUrl = new URL("http://127.0.0.1/personal-agent/brain/events");
    const events = (await host.forward(new Request(eventsUrl), eventsUrl)).body.getReader();
    let heard = "";
    await waitFor(async () => {
      heard += Buffer.from((await events.read()).value).toString();
      return heard.includes('"devices"');
    }, "devices on the event stream");
    await events.cancel();
    const current = heard.split("\n").find((line) => line.includes('"type":"devices"'));
    assert.deepEqual(
      JSON.parse(current).devices.map(({ name, online }) => [name, online]),
      [["Work Mac", true]]
    );
    // A paired device may see how busy each computer is.
    const usageUrl = new URL(`http://127.0.0.1/personal-agent/devices/${node.id}/resources`);
    const usage = await (await host.forward(new Request(usageUrl), usageUrl)).json();
    assert.deepEqual(Object.keys(usage), ["system", "cpu", "memory", "disk", "memoryBytes", "diskBytes"]);
    assert.ok(usage.memory > 0 && usage.memory <= 100);
    // Other computers' projects are for Queen's own tools, not for a paired device.
    const url = new URL("http://127.0.0.1/personal-agent/nodes");
    assert.equal((await host.forward(new Request(url), url)).status, 404);

    // While the backend is away the computer is still online and says what is wrong.
    const ready = backend;
    backend = undefined;
    const waiting = (await control(home, "/nodes")).nodes[0];
    assert.equal(waiting.online, true);
    assert.match(waiting.problem, /还没有准备好/);
    backend = ready;

    // Queen restarts: the desktop comes back without the page asking for anything.
    await queen.stop();
    queen = await startQueen(env);
    await waitFor(async () => (await control(home, "/nodes")).nodes[0].projects, "reconnected to Queen");

    // The app closes: the computer goes offline, last seen just now rather than when it connected.
    const closedAt = Date.now();
    host.close();
    const gone = await waitFor(async () => {
      const [device] = (await control(home, "/devices")).devices;
      return !device.online && Date.parse(device.lastSeenAt) >= closedAt && device;
    }, "offline");
    assert.equal((await control(home, "/nodes")).nodes[0].projects, undefined);

    // The app opens again and connects by itself.
    host = desktop();
    await host.start();
    const back = await waitFor(
      async () => (await control(home, "/devices")).devices.find((device) => device.online),
      "online again"
    );
    assert.equal(back.id, gone.id);
  }
);

test("the desktop passes Queen's requests to the node routes and nowhere else", async (t) => {
  const asked = [];
  const backend = createHttpServer(async (incoming, response) => {
    asked.push([incoming.method, incoming.url, incoming.headers["x-formicand-token"]]);
    if (incoming.url === "/api/node/slow") return;
    if (incoming.method === "POST") {
      let text = "";
      for await (const chunk of incoming.setEncoding("utf8")) text += chunk;
      return response.writeHead(200, { "content-type": "application/json" }).end(text);
    }
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((done) => backend.listen(0, "127.0.0.1", done));
  let ready = true;
  const node = createAgentNode({
    getBackend: () => (ready ? { url: `http://127.0.0.1:${backend.address().port}`, token: "t" } : undefined),
    timeoutMs: 200
  });
  const door = createServer((socket) => node.serve(socket));
  await new Promise((done) => door.listen(0, "127.0.0.1", done));
  t.after(() => {
    node.close();
    door.close();
    backend.closeAllConnections();
    backend.close();
  });
  const ask = (path, method = "GET", body = undefined) =>
    new Promise((done, fail) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port: door.address().port,
          path,
          method,
          agent: false,
          headers: body ? { "content-length": Buffer.byteLength(body) } : {}
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
          response.on("end", () => done({ status: response.statusCode, body: JSON.parse(text) }));
        }
      );
      outgoing.once("error", fail);
      outgoing.end(body);
    });

  assert.equal((await ask("/node/projects?x=1")).status, 200);
  assert.deepEqual(asked, [["GET", "/api/node/projects?x=1", "t"]]);
  for (const path of [
    "/tasks",
    "/api/tasks",
    "/node",
    "/node/../tasks",
    "/node/%2e%2e/tasks",
    "/node/x/../../tasks",
    "/node\\..\\tasks",
    "//evil.example/node/projects",
    "http://evil.example/node/projects"
  ])
    assert.equal((await ask(path)).status, 404, path);
  assert.equal((await ask("/node/projects", "DELETE")).status, 405);
  assert.equal((await ask("/node/jobs", "POST", JSON.stringify({ a: "长".repeat(100_000) }))).status, 413);
  assert.equal(asked.length, 1);
  assert.deepEqual((await ask("/node/jobs", "POST", '{"title":"一件活"}')).body, { title: "一件活" });
  assert.deepEqual(asked.at(-1), ["POST", "/api/node/jobs", "t"]);
  assert.match((await ask("/node/slow")).body.error, /没有及时回应/);
  ready = false;
  assert.equal((await ask("/node/projects")).status, 503);
});

/** Queen's side of the links in this process, with devices already paired. */
async function queenSide(t) {
  const home = await mkdtemp(join(tmpdir(), "fn-"));
  const devices = new Devices(home);
  await devices.open();
  const key = keyPair();
  const http = createHttpServer((_request, response) => response.end("{}"));
  const links = new LinkServer({
    identity: () => Promise.resolve({ privateKey: key.privateKey }),
    devices,
    pairing: new PairingCodes(),
    version: "t",
    http,
    port: 0
  });
  await links.setAddresses([]);
  const clients = [];
  t.after(async () => {
    // First, so the devices leaving are not written down while the folder goes.
    links.close();
    for (const client of clients) client.close();
    await rm(home, { recursive: true, force: true });
  });
  return {
    devices,
    links,
    http,
    key,
    async connect(self) {
      const device = keyPair();
      const { id } = await devices.add(device.raw, self.name);
      const client = new AgentClient(
        { host: "127.0.0.1", port: links.port, agentKey: key.raw },
        device.privateKey,
        self
      );
      clients.push(client);
      await client.connect();
      await waitFor(() => links.linkOf(id), "linked");
      return { id, client };
    }
  };
}

test("a computer that cannot take requests or stops answering is reported, not waited on", async (t) => {
  const queen = await queenSide(t);
  const nodes = new Nodes(queen.devices, queen.links, 150);
  // An older Formicand says nothing about node routes, and refuses a stream it does not listen for.
  const old = await queen.connect({ name: "Old Mac" });
  await assert.rejects(linkRequest(queen.links.linkOf(old.id).link, { path: "/node/projects" }), /中止了/);
  const [before] = await nodes.list();
  assert.equal(before.online, true);
  assert.match(before.problem, /版本太旧/);
  // It still works as a client.
  const answer = await old.client.exchange({ path: "/status" });
  answer.body.resume();
  assert.equal(answer.status, 200);

  // One that went to sleep keeps its link looking open; asking finds out and it goes offline.
  const ignore = (stream) => stream.on("error", () => {});
  const asleep = await queen.connect({ name: "Asleep", serve: ignore });
  await delay(200);
  const asked = Date.now();
  const silent = (await nodes.list()).find((node) => node.id === asleep.id);
  assert.equal(silent.online, false);
  assert.match(silent.problem, /没有及时回应/);
  // Last seen until now, not when it connected.
  assert.ok(Date.parse(silent.lastSeenAt) >= asked);
  assert.equal(queen.links.linkOf(asleep.id), undefined);

  // One that is late while its link is in use stays online.
  const busy = await queen.connect({ name: "Busy", serve: ignore });
  let using = true;
  const traffic = (async () => {
    while (using) {
      (await busy.client.exchange({ path: "/status" })).body.resume();
      await delay(10);
    }
  })();
  const late = (await nodes.list()).find((node) => node.id === busy.id);
  using = false;
  await traffic;
  assert.equal(late.online, true);
  assert.equal(late.lastSeenAt, undefined);
  assert.match(late.problem, /没有及时回应/);
});

test("a large answer leaves room for other requests on the link", async (t) => {
  const queen = await queenSide(t);
  const size = 24 * 1024 * 1024;
  let received = 0;
  let receivedAtAsk;
  const { id, client } = await queen.connect({
    name: "Mac",
    serve: (stream) => {
      receivedAtAsk ??= received;
      stream.on("error", () => {}).resume();
    }
  });
  queen.http.removeAllListeners("request");
  queen.http.on("request", (_request, response) => {
    response.end(Buffer.alloc(size));
    // Asked once the whole answer was handed over.
    queen.links
      .linkOf(id)
      .link.openStream()
      .on("error", () => {});
  });
  const answer = await client.exchange({ path: "/big" });
  for await (const chunk of answer.body) received += chunk.length;
  assert.equal(received, size);
  assert.ok(receivedAtAsk < size / 2, `asked after ${receivedAtAsk} bytes`);
});

test("a device that keeps its link dials again when it drops, and stops once closed", async (t) => {
  const queen = await queenSide(t);
  const { id, client } = await queen.connect({ name: "Mac", version: "1.2.3", serve: () => {} });
  assert.deepEqual(queen.links.linkOf(id).hello, { v: 1, name: "Mac", version: "1.2.3", node: NODE_API });
  client.keepConnected();
  let changes = 0;
  queen.links.on("presence", () => (changes += 1));
  const first = queen.links.linkOf(id).link;
  first.close();
  await waitFor(() => queen.links.linkOf(id), "dialed again");
  assert.notEqual(queen.links.linkOf(id).link, first);
  assert.ok(changes >= 2);
  client.close();
  await waitFor(() => !queen.links.linkOf(id), "closed");
  await delay(1300);
  assert.equal(queen.links.linkOf(id), undefined);
});

test("a device drops an Agent that floods a request it opened", async (t) => {
  const queen = await queenSide(t);
  const device = keyPair();
  const { id } = await queen.devices.add(device.raw, "Mac");
  const { link } = await dialLink({
    host: "127.0.0.1",
    port: queen.links.port,
    agentKey: queen.key.raw,
    deviceKey: device.privateKey,
    hello: { name: "Mac" }
  });
  t.after(() => link.close());
  // The device never reads this stream.
  link.on("stream", (stream) => stream.on("error", () => {}));
  const closed = new Promise((done) => link.once("close", done));
  const { link: agent } = await waitFor(() => queen.links.linkOf(id), "linked");
  const stream = agent.openStream();
  stream.on("error", () => {});
  stream.write(Buffer.alloc(MAX_STREAM_BUFFER + 70_000));
  assert.match((await closed).message, /积压/);
});

test("a hello's version and node routes are checked", () => {
  const hello = (extra) => parseHello(Buffer.from(JSON.stringify({ v: 1, name: "x", ...extra })));
  assert.deepEqual(hello({ version: "0.2.0-beta.1", node: 1 }), {
    v: 1,
    name: "x",
    version: "0.2.0-beta.1",
    node: 1
  });
  assert.throws(() => hello({ version: "1\n2" }), /版本号/);
  assert.throws(() => hello({ version: "1".repeat(65) }), /版本号/);
  assert.throws(() => hello({ node: "1" }), /节点接口/);
});
