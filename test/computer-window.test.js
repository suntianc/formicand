import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer, Server } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Computers, tailnetAddresses } from "../dist/src/kit/link/computers.js";
import { directories } from "../dist/src/kit/link/directory.js";
import { dialLink, LinkError, LinkRefusedError, STREAM_WINDOW } from "../dist/src/kit/link/link.js";
import { createNodeServer } from "../dist/src/kit/link/node-server.js";
import { LinkListener, OpenLinks } from "../dist/src/kit/link/listener.js";
import { keyFingerprint } from "../dist/src/kit/link/noise.js";
import { createPairedDevice } from "../dist/src/kit/link/paired-device.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { startDashboard } from "./dashboard-fixture.mjs";
import { fixtureBackend, fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { control, keyPair, queenSide, startQueen, waitFor } from "./fixtures/queen.mjs";

const require = createRequire(import.meta.url);
const { createPersonalAgentHost } = require("../desktop/personal-agent.cjs");

const unix = process.platform !== "win32";

/** One of the owner's computers: the desktop's side of a real link, with a backend of its own when it has one. */
function desktop(root, home, name, backend) {
  const heard = [];
  const host = createPersonalAgentHost({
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
    getBackend: () => backend,
    onComputers: (value) => heard.push(value),
    // Any free port, on this machine alone.
    listen: { port: 0, addresses: () => [] }
  });
  /** How another computer stands from this one. */
  const sees = async (other) => (await host.computers()).others.find((entry) => entry.name === other);
  return {
    host,
    heard,
    sees,
    reaches: (other) =>
      waitFor(async () => {
        const seen = await sees(other);
        return seen?.controllable && seen;
      }, `${name} reaches ${other}`),
    /** What the page of this computer asks of another's Formicand. */
    ask(id, path, init) {
      const url = new URL(`http://127.0.0.1/personal-agent/computers/${id}${path}`);
      return host.forward(new Request(url, init), url);
    }
  };
}

/** A real Queen in a folder of her own, that can be started again on the same port. */
async function ownQueen(t) {
  const root = await mkdtemp("/tmp/fw-");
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
  let queen = await startQueen(env);
  const computers = [];
  t.after(async () => {
    for (const { host } of computers) host.close();
    await queen?.stop();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    home,
    computer(name, backend) {
      const made = desktop(root, home, name, backend);
      computers.push(made);
      return made;
    },
    async stop() {
      await queen.stop();
      queen = undefined;
    },
    start: async () => void (queen = await startQueen(env))
  };
}

test("one computer's window works in another computer, as if it were there", { skip: !unix }, async (t) => {
  const queen = await ownQueen(t);
  const dashboard = await startDashboard();
  t.after(() => dashboard.stop());
  const here = queen.computer("Here");
  const there = queen.computer("There", {
    url: dashboard.base,
    token: fixtureBackend(dashboard.base).token
  });
  await here.host.pairLocal();
  // With no other computer there is nobody to answer, and no port is opened.
  assert.deepEqual((await here.host.computers()).others, []);
  await there.host.pairLocal();
  const { id } = await here.reaches("There");
  const ask = (path, init) => here.ask(id, path, init);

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
  const missing = await fixtureFetch(`${dashboard.base}/api/projects/no-such-project`, { method: "DELETE" });
  const refused = await ask("/api/projects/no-such-project", { method: "DELETE" });
  assert.ok(missing.status >= 400);
  assert.deepEqual([refused.status, await refused.json()], [missing.status, await missing.json()]);
  // Nothing outside its interface, whatever the path is dressed as.
  for (const path of ["/", "/index.html", "/apix/tasks", "/api/../index.html"])
    assert.equal((await ask(path)).status, 404, path);
  // Queen's own tools use her local channel, and it does not lead here.
  assert.equal((await control(queen.home, `/computers/${id}/api/tasks`)).error, "没有这个接口");
  assert.equal((await control(queen.home, "/computers")).error, "没有这个接口");
  // This computer's backend is not ready, so the other one hears that.
  const back = await there.reaches("Here");
  assert.equal((await there.ask(back.id, "/api/tasks")).status, 503);

  there.host.close();
  await waitFor(async () => !(await here.sees("There")).online, "offline");
  const away = await ask("/api/tasks");
  assert.equal(away.status, 502);
  assert.deepEqual(await away.json(), { error: "这台电脑不在线", code: "computer_offline" });
});

test(
  "computers find each other while Queen is away, also after a restart, until she removes one",
  { skip: !unix },
  async (t) => {
    const queen = await ownQueen(t);
    const answers = createHttpServer((_request, response) =>
      response.writeHead(200, { "content-type": "application/json" }).end('{"here":true}')
    );
    await new Promise((done) => answers.listen(0, "127.0.0.1", done));
    t.after(() => answers.close());
    const backend = { url: `http://127.0.0.1:${answers.address().port}`, token: "mine" };
    const here = queen.computer("Here");
    const there = queen.computer("There", backend);
    await here.host.pairLocal();
    await there.host.pairLocal();
    const { id } = await here.reaches("There");
    await there.reaches("Here");

    await queen.stop();
    await waitFor(async () => !(await here.host.status()).agent.connected, "Queen is away");
    assert.equal((await here.ask(id, "/api/state")).status, 200);
    // The app is opened again while she is still away: it goes by what it kept.
    here.host.close();
    const again = queen.computer("Here");
    await again.host.start();
    await again.reaches("There");
    assert.equal((await again.ask(id, "/api/state")).status, 200);
    assert.equal((await again.host.status()).agent.connected, false);

    // She is back and removes this computer: the other one cuts it off at once, and it forgets the others.
    await queen.start();
    await waitFor(async () => (await again.host.status()).agent.connected, "Queen is back", 1200);
    await waitFor(async () => (await there.host.status()).agent.connected, "for both", 1200);
    const { devices } = await control(queen.home, "/devices");
    const own = devices.find(({ name }) => name === "Here").id;
    await control(queen.home, `/devices/${own}`, "DELETE");
    await waitFor(async () => !(await again.sees("There")), "it knows nobody", 1200);
    assert.equal((await again.ask(id, "/api/state")).status, 502);
    assert.deepEqual((await there.host.computers()).others, []);
    const record = join(queen.root, "Here", "personal-agent.json");
    await waitFor(
      async () => JSON.parse(await readFile(record, "utf8")).directory === undefined,
      "nor after its next start"
    );
  }
);

test(
  "a computer renamed in one window has that name in every window, also while Queen is away",
  { skip: !unix },
  async (t) => {
    const queen = await ownQueen(t);
    const here = queen.computer("Here");
    const there = queen.computer("There");
    await here.host.pairLocal();
    await there.host.pairLocal();
    const { id } = await here.reaches("There");
    const own = (await there.reaches("Here")).id;
    const rename = async (device, name) => {
      const url = new URL(`http://127.0.0.1/personal-agent/devices/${device}/name`);
      const body = JSON.stringify({ name });
      const headers = { "content-type": "application/json" };
      return here.host.forward(new Request(url, { method: "PUT", headers, body }), url);
    };
    const named = (computer, name) =>
      waitFor(async () => (await computer.host.computers()).name === name, `it is ${name}`);

    assert.equal((await rename(id, "公司电脑")).status, 200);
    assert.equal((await rename(own, "家里的 Mac")).status, 200);
    await here.reaches("公司电脑");
    await named(there, "公司电脑");
    await there.reaches("家里的 Mac");
    await named(here, "家里的 Mac");
    assert.equal((await rename(id, "a\u202eb")).status, 400);
    assert.equal((await rename(id, 7)).status, 400);

    await queen.stop();
    here.host.close();
    const again = queen.computer("Here");
    await again.host.start();
    await again.reaches("公司电脑");
    await named(again, "家里的 Mac");

    await queen.start();
    await waitFor(async () => (await there.host.status()).agent.connected, "Queen is back", 1200);
    await control(queen.home, `/devices/${id}/name`, "PUT", { name: "" });
    await named(there, "There");
  }
);

test("only the owner's computers with a client are let in, and why one cannot be reached is said", async (t) => {
  const people = Object.fromEntries(
    ["mac", "pc", "box", "stranger"].map((name) => {
      const pair = keyPair();
      return [name, { ...pair, id: keyFingerprint(pair.raw) }];
    })
  );
  const entry = (name, extra) => ({
    id: people[name].id,
    name,
    publicKey: people[name].raw.toString("base64url"),
    ...extra
  });
  const made = [];
  const computers = (name, options = {}) => {
    const one = new Computers({
      self: () => ({ name, version: "1", ...options.self }),
      serve: (stream) => stream.end(),
      port: 0,
      addresses: () => []
    });
    made.push(one);
    return one;
  };
  t.after(() => made.forEach((one) => one.close()));
  const box = computers("box", { self: { kind: "server" } });
  const listening = new Promise((done) => box.once("port", done));
  // The server is told of a computer and, by a Queen that is wrong, of another server.
  const known = [entry("mac"), entry("pc", { kind: "server" })];
  box.adopt({ computers: known, online: [] }, people.box.privateKey);
  const port = await listening;
  assert.deepEqual(box.list(), [], "it works in no other computer");
  const dial = (name) =>
    dialLink({
      host: "127.0.0.1",
      port,
      agentKey: people.box.raw,
      deviceKey: people[name].privateKey,
      hello: { name }
    });
  const { link } = await dial("mac");
  await assert.rejects(dial("stranger"), LinkRefusedError);
  await assert.rejects(dial("pc"), LinkRefusedError);
  // Removed, it is cut off at once and not let in again; with nobody left the port is closed.
  const cut = new Promise((done) => link.once("close", done));
  box.adopt({ computers: known.slice(1), online: [] }, people.box.privateKey);
  await cut;
  await assert.rejects(dial("mac"), /ECONNREFUSED/);
  assert.equal(box.port, undefined);

  const mac = computers("mac");
  const dead = await availableLocalHttpPort();
  mac.adopt(
    {
      computers: [
        entry("pc"),
        entry("box", { kind: "server", host: "127.0.0.1", port: dead }),
        entry("stranger", { host: "127.0.0.1", port: dead })
      ],
      online: [people.pc.id, people.box.id]
    },
    people.mac.privateKey
  );
  await waitFor(() => mac.list().some(({ problem }) => problem === "unreachable"), "a dial that failed");
  assert.deepEqual(
    mac.list().map(({ name, online, controllable, problem }) => [name, online, controllable, problem]),
    [
      ["pc", true, false, "outdated"],
      ["box", true, false, "unreachable"],
      ["stranger", false, false, undefined]
    ]
  );
  await assert.rejects(mac.exchange(people.box.id, { path: "/api/state" }), { code: "computer_offline" });
  // Without Queen nobody can say more than that they do not answer.
  mac.seen([]);
  assert.ok(mac.list().every(({ online }) => !online));
});

test("a link outlives what Queen says of its address, and one that is back is dialed anew", async (t) => {
  const mac = keyPair();
  const pc = keyPair();
  const idOf = (key) => keyFingerprint(key.raw);
  const entry = (key, name, extra) => ({
    id: idOf(key),
    name,
    publicKey: key.raw.toString("base64url"),
    ...extra
  });
  const options = { serve: (stream) => stream.end(), port: 0, addresses: () => [] };
  const here = new Computers({ ...options, self: () => ({ name: "mac" }) });
  const there = [];
  const open = async () => {
    const one = new Computers({ ...options, self: () => ({ name: "pc" }) });
    there.push(one);
    const listening = new Promise((done) => one.once("port", done));
    one.adopt({ computers: [entry(mac, "mac")], online: [] }, pc.privateKey);
    return await listening;
  };
  // A machine that is off: whoever dials it waits, and hears nothing.
  const silent = createServer((socket) => socket.on("error", () => {}));
  await new Promise((done) => silent.listen(0, "127.0.0.1", done));
  t.after(() => {
    here.close();
    for (const one of there) one.close();
    silent.close();
  });
  const port = await open();
  const told = (extra, online = [idOf(pc)]) =>
    here.adopt({ computers: [entry(pc, "pc", extra)], online }, mac.privateKey);
  const stands = () =>
    here.list().map(({ online, controllable, problem }) => [online, controllable, problem])[0];
  const linked = () => waitFor(() => stands()[1], "a direct link");
  let dropped = 0;
  told({ host: "127.0.0.1", port });
  await linked();
  here.on("change", () => (dropped += stands()[1] ? 0 : 1));
  // Queen does not know her own address for a moment, then names another.
  told({ port });
  told({ host: "127.0.0.1", port: silent.address().port });
  await delay(50);
  assert.deepEqual([stands(), dropped], [[true, true, undefined], 0]);

  // It is switched off, so dials fail; back at Queen, it is not called unreachable for that.
  there.pop().close();
  await waitFor(() => !stands()[1], "gone");
  here.seen([]);
  const dead = await availableLocalHttpPort();
  told({ host: "127.0.0.1", port: dead }, []);
  told({ host: "127.0.0.1", port: dead });
  await waitFor(() => stands()[2] === "unreachable", "a dial that failed");
  here.seen([]);
  const seen = [];
  here.on("change", () => seen.push(stands()[2]));
  here.seen([idOf(pc)]);
  assert.deepEqual(seen, [undefined]);
  // A dial that still waits for the old address does not hold up the new one.
  told({ host: "127.0.0.1", port: silent.address().port });
  await delay(50);
  told({ host: "127.0.0.1", port: await open() });
  // Sooner than the second after which a dial that failed is tried again.
  await waitFor(() => stands()[1], "the new address", 25);
});

test("all addresses change to another port when it is taken at one, and a link that is over takes no place", async (t) => {
  const taken = createServer();
  // Nothing has it on loopback's IPv4 address, which stands first.
  await new Promise((done) => taken.listen(0, "::1", done));
  const { port } = taken.address();
  const moves = [];
  const listener = new LinkListener({
    key: () => assert.fail("nobody connects"),
    port,
    anyPort: true,
    full: () => false,
    visit: () => assert.fail("nobody connects"),
    moved: () => moves.push(listener.port)
  });
  t.after(() => {
    listener.close();
    taken.close();
  });
  await listener.setAddresses(["::1"]);
  assert.deepEqual(listener.addresses, ["127.0.0.1", "::1"]);
  assert.deepEqual(moves, [listener.port]);
  assert.notEqual(listener.port, port);

  // An address that refuses every port leaves those that work where they are.
  const { port: working } = listener;
  const { listen } = Server.prototype;
  const refusing = t.mock.method(Server.prototype, "listen", function (options, ready) {
    if (options.host !== "127.0.0.2") return listen.call(this, options, ready);
    process.nextTick(() => this.emit("error", Object.assign(new Error("not allowed"), { code: "EACCES" })));
    return this;
  });
  for (let round = 0; round < 2; round += 1) {
    await listener.setAddresses(["::1", "127.0.0.2"]);
    assert.deepEqual([listener.port, listener.addresses], [working, ["127.0.0.1", "::1"]]);
  }
  assert.deepEqual(moves, [working]);
  refusing.mock.restore();

  // Once closed it takes no port again, not even for a moment.
  listener.close();
  const asked = t.mock.method(Server.prototype, "listen", () => assert.fail("it is closed"));
  await listener.setAddresses(["::1"]);
  assert.equal(asked.mock.callCount(), 0);
  assert.deepEqual(listener.addresses, []);
  asked.mock.restore();

  const links = new OpenLinks();
  for (let count = 0; count < 40; count += 1)
    links.add({ closed: true, once: () => {} }, { device: String(count) }, () => assert.fail("never open"));
  assert.equal(links.full, false);
});

test("Queen is asked for the directory and told the port until both are done, once for each link", async (t) => {
  const queen = await queenSide(t);
  const mac = keyPair();
  const file = join(queen.home, "paired.json");
  const device = createPairedDevice({
    file,
    key: { open: async (sealed) => sealed, seal: async (secret) => secret },
    hostname: () => "pc",
    node: { serve() {}, serveWindow() {}, close() {} },
    listen: { port: 0, addresses: () => [] }
  });
  t.after(() => device.close());
  await device.identity();
  const record = JSON.parse(await readFile(file, "utf8"));
  const { id } = await queen.devices.add(Buffer.from(record.device.publicKey, "base64url"), "pc");
  const publicKey = queen.key.raw.toString("base64url");
  const computers = [{ id: keyFingerprint(mac.raw), name: "mac", publicKey: mac.raw.toString("base64url") }];
  const agent = {
    publicKey,
    fingerprint: keyFingerprint(queen.key.raw),
    host: "127.0.0.1",
    port: queen.links.port,
    pairedAt: new Date().toISOString()
  };
  await writeFile(file, JSON.stringify({ ...record, agent, directory: { agent: publicKey, computers } }));

  let ready = false;
  const asked = { GET: 0, PUT: 0 };
  const following = new Set();
  queen.http.removeAllListeners("request");
  queen.http.on("request", (request, response) => {
    asked[request.method] += 1;
    request.resume();
    if (!ready) return void response.writeHead(500).end("{}");
    if (request.method === "PUT") return void response.end("{}");
    following.add(response);
    response.once("close", () => following.delete(response));
    response.write(`${JSON.stringify({ computers, online: [] })}\n`);
  });
  t.mock.method(console, "warn", () => {});
  await device.start();
  await waitFor(() => asked.GET === 1 && asked.PUT === 1, "both refused");
  queen.links.linkOf(id).link.close();
  await waitFor(() => asked.GET === 2 && asked.PUT === 2, "refused on the next link as well");
  ready = true;
  // The first link's round would come first, and is not to go on.
  await waitFor(() => following.size === 1 && asked.PUT === 3, "both done");
  await delay(500);
  assert.deepEqual([asked, following.size], [{ GET: 3, PUT: 3 }, 1]);
});

test("only Tailscale's own addresses are listened on", () => {
  const ipv4 = (address, netmask) => ({ address, netmask, family: "IPv4" });
  assert.deepEqual(
    tailnetAddresses({
      en0: [ipv4("192.168.1.2", "255.255.255.0"), ipv4("100.72.0.9", "255.192.0.0")],
      utun4: [
        ipv4("100.101.102.103", "255.255.255.255"),
        { address: "fd7a:115c:a1e0::1", netmask: "ffff:ffff:ffff::", family: "IPv6" }
      ]
    }),
    ["100.101.102.103", "fd7a:115c:a1e0::1"]
  );
});

test("a port that is taken gives way to a free one, and Queen's list is read whole", async (t) => {
  const taken = createServer();
  await new Promise((done) => taken.listen(0, "127.0.0.1", done));
  const { port } = taken.address();
  const mac = keyPair();
  const pc = keyPair();
  const one = new Computers({
    self: () => ({ name: "mac" }),
    serve: () => {},
    port,
    addresses: () => []
  });
  t.after(() => {
    one.close();
    taken.close();
  });
  const bound = new Promise((done) => one.once("port", done));
  const entry = { id: keyFingerprint(pc.raw), name: "pc", publicKey: pc.raw.toString("base64url") };
  one.adopt({ computers: [entry], online: [] }, mac.privateKey);
  assert.notEqual(await bound, port);

  // One the system keeps back, as Windows does with ranges of them, is as good as taken.
  if (unix && process.getuid() !== 0) {
    const freed = Promise.withResolvers();
    const listener = new LinkListener({
      key: () => Promise.resolve(mac.privateKey),
      port: 1,
      anyPort: true,
      full: () => false,
      visit: () => assert.fail("nobody connects"),
      moved: () => freed.resolve(listener.port)
    });
    t.after(() => listener.close());
    await listener.setAddresses([]);
    assert.ok((await freed.promise) > 1);
  }

  const read = async (...chunks) => {
    const all = [];
    for await (const directory of directories(Readable.from(chunks.map((chunk) => Buffer.from(chunk)))))
      all.push(directory);
    return all;
  };
  const line = `${JSON.stringify({ computers: [entry, { ...entry, kind: "phone" }], online: [] })}\n`;
  assert.deepEqual(await read(line.slice(0, 20), line.slice(20) + line), [
    { computers: [entry], online: [] },
    { computers: [entry], online: [] }
  ]);
  for (const wrong of [
    "nonsense\n",
    "{}\n",
    `${JSON.stringify({ computers: [{ ...entry, id: "0000-0000-0000-0000" }], online: [] })}\n`,
    `${JSON.stringify({ computers: [{ ...entry, host: "8.8.8.8", port: 1 }], online: [] })}\n`
  ])
    await assert.rejects(read(wrong), LinkError, wrong);
});

test("a window's requests keep to this computer's own interface and carry no session of theirs", async (t) => {
  const seen = [];
  const backend = createHttpServer((request, response) => {
    seen.push([request.method, request.url, request.headers]);
    if (request.url === "/api/hang") return;
    response.writeHead(200, { "content-type": "text/plain", "x-inner": "1" }).end("ok");
  });
  await new Promise((done) => backend.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${backend.address().port}`;
  const node = createNodeServer({ getBackend: () => ({ url, token: "mine" }) });
  const door = createServer((socket) => node.serveWindow(socket));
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
      if (path === "/api/hang") setTimeout(() => outgoing.destroy(), 100);
    });
  const answer = await ask("/api/tasks?a=1", {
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
    "/tasks",
    "/window/api/tasks",
    "/node/projects",
    "//evil.example/api/tasks",
    "/\\evil.example/api/tasks",
    "/api/../index.html",
    "/%2e%2e/api",
    // It gets what a page uses: not the desktop host's routes, Queen's, nor sessions.
    "/api/host/computer/connect",
    "/api/x/../host/attachment-reference",
    "/api/node/projects",
    "/api/session",
    "/api/session/1"
  ])
    assert.equal((await ask(wrong)).statusCode, 404, wrong);
  assert.equal(seen.length, 1);
  // Whoever asked has gone: the backend is not left answering.
  const left = new Promise((done) =>
    backend.once("request", (_request, response) => response.once("close", done))
  );
  await assert.rejects(ask("/api/hang"));
  await left;
});

test(
  "what one computer's page says in headers reaches the other's backend, and a broken way is named",
  { skip: !unix },
  async (t) => {
    const queen = await ownQueen(t);
    let seen;
    const backend = createHttpServer((request, response) => {
      seen = request.headers;
      if (request.method === "POST") return there.host.close();
      response.setHeader("set-cookie", "a=b").end("{}");
    });
    await new Promise((done) => backend.listen(0, "127.0.0.1", done));
    t.after(() => {
      backend.closeAllConnections();
      backend.close();
    });
    const here = queen.computer("Here");
    const there = queen.computer("There", {
      url: `http://127.0.0.1:${backend.address().port}`,
      token: "mine"
    });
    await here.host.pairLocal();
    await there.host.pairLocal();
    const { id } = await here.reaches("There");
    const answered = await here.ask(id, "/api/tasks", {
      headers: {
        "x-formicand-read-only": "1",
        "x-formicand-history": "h",
        "x-formicand-detail-revision": "r",
        "x-formicand-token": "theirs"
      }
    });
    assert.equal(answered.status, 200);
    assert.equal(answered.headers.get("set-cookie"), null);
    assert.deepEqual(
      ["read-only", "history", "detail-revision", "token"].map((name) => seen[`x-formicand-${name}`]),
      ["1", "h", "r", "mine"]
    );
    // It arrived and the computer went before it answered: the page is told it cannot know.
    const lost = await here.ask(id, "/api/tasks", { method: "POST", body: "{}" });
    assert.deepEqual([lost.status, (await lost.json()).code], [502, "computer_unreachable"]);
  }
);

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
