import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deviceName, LinkError } from "../dist/src/kit/link/link.js";
import { keyFingerprint } from "../dist/src/kit/link/noise.js";
import { formatPairingCode, parsePairingCode } from "../dist/src/kit/link/pairing-code.js";
import { createPairedDevice } from "../dist/src/kit/link/paired-device.js";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { keyPair, queenSide } from "./fixtures/queen.mjs";

const require = createRequire(import.meta.url);
const { createPersonalAgentHost, personalAgentRoute } = require("../desktop/personal-agent.cjs");
const { createSessionTransport } = require("../desktop/session-transport.cjs");
const { createBundledWebHandler } = require("../desktop/bundled-web.cjs");

const cli = resolve("dist/agent/cli.js");
const unix = process.platform !== "win32";
const shortRoot = () => mkdtemp(unix ? "/tmp/fd-" : join(tmpdir(), "fd-"));
const key = Buffer.alloc(32, 7).toString("base64url");

test("a pairing code says where the Agent is, and a bad one says what is wrong", () => {
  const code = parsePairingCode(
    formatPairingCode({ publicKey: key, token: "abc", host: "box.tail1.ts.net", port: 47821 })
  );
  assert.deepEqual(code, {
    agentKey: Buffer.alloc(32, 7),
    token: "abc",
    host: "box.tail1.ts.net",
    port: 47821
  });
  // Without a tailnet name the Agent is on this machine.
  assert.equal(
    parsePairingCode(`  ${formatPairingCode({ publicKey: key, token: "abc", port: 1 })}\n`).host,
    undefined
  );
  const bad = (text, pattern) =>
    assert.throws(
      () => parsePairingCode(text),
      (error) => error instanceof LinkError && pattern.test(error.message)
    );
  bad("hello", /不是 Queen 的配对码/);
  bad("https://pair?v=1", /不是 Queen 的配对码/);
  bad(formatPairingCode({ publicKey: key, token: "abc", port: 1 }).replace("v=1", "v=2"), /版本/);
  bad(formatPairingCode({ publicKey: key.slice(0, 20), token: "abc", port: 1 }), /公钥不完整/);
  bad(formatPairingCode({ publicKey: key, token: "", port: 1 }), /口令不完整/);
  bad(formatPairingCode({ publicKey: key, token: "abc", host: "a b", port: 1 }), /机器名/);
  bad(formatPairingCode({ publicKey: key, token: "abc" }), /没有端口/);
});

test("a device name keeps what the Agent accepts and drops the rest", () => {
  assert.equal(deviceName("  Sun's‮ MacBook\n Pro  "), "Sun's MacBook Pro");
  assert.equal(deviceName("👨‍💻"), "👨‍💻");
  assert.equal(Array.from(deviceName("字".repeat(80))).length, 64);
  assert.equal(deviceName("​\u0007"), "Formicand");
});

/** A stand-in for Electron's safeStorage that a test can turn off. */
function fakeStorage() {
  return {
    available: true,
    isEncryptionAvailable() {
      return Promise.resolve(this.available);
    },
    encryptString: (text) => Promise.resolve(Buffer.from(`sealed:${text}`)),
    decryptString: (bytes) => Promise.resolve(bytes.toString().slice("sealed:".length)),
    getSelectedStorageBackend: () => "basic_text"
  };
}

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((done) => child.once("exit", done));
  return new Promise((done, fail) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) done({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => fail(new Error(`serve exited with ${code}: ${output}`)));
  });
}

function control(home, path, method = "GET", body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, fail) => {
    const outgoing = request(
      {
        socketPath: join(home, "agent.sock"),
        path,
        method,
        headers: payload ? { "content-type": "application/json" } : {}
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
        response.on("end", () => done(JSON.parse(text)));
      }
    );
    outgoing.once("error", fail);
    outgoing.end(payload);
  });
}

async function waitFor(check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("timed out");
}

const page = (path, init) => {
  const url = new URL(`http://127.0.0.1:4100/personal-agent${path}`);
  return [new Request(url, init), url];
};

test(
  "the desktop pairs with an Agent on this machine and passes the window's requests to it",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    const home = join(root, "home");
    const userData = join(root, "desktop");
    // Tailscale is logged out: the code has no host and the desktop dials loopback.
    await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
    await chmod(join(root, "tailscale"), 0o755);
    const env = {
      ...process.env,
      PATH: `${root}:/usr/bin:/bin`,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: "0"
    };
    const service = await startService(env);
    const storage = fakeStorage();
    const host = () =>
      createPersonalAgentHost({ userData, appRoot: process.cwd(), storage, hostname: () => "Test‮Mac" });
    let desktop = host();
    try {
      assert.equal((await desktop.forward(...page("/status"))).status, 409);
      assert.deepEqual(await desktop.status(), { device: null, agent: null, pairing: false });
      const { fingerprint } = await desktop.identity();
      assert.equal((await desktop.identity()).fingerprint, fingerprint);
      // The key is sealed by the system store and the file is the owner's alone.
      const saved = await readFile(join(userData, "personal-agent.json"), "utf8");
      assert.match(JSON.parse(saved).device.ciphertext, /^[A-Za-z0-9+/=]+$/);
      assert.equal((await stat(join(userData, "personal-agent.json"))).mode & 0o777, 0o600);

      const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
      const code = stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0];
      assert.equal(new URL(code).searchParams.get("h"), null);

      let pending;
      const paired = desktop.pair(code, (notice) => (pending = notice));
      await assert.rejects(desktop.pair(code), /正在配对/);
      const asked = await waitFor(async () => (await control(home, "/devices")).request);
      // The owner sees the name the device could say and the fingerprint it shows.
      assert.equal(asked.name, "TestMac");
      assert.equal(asked.fingerprint, fingerprint);
      await waitFor(() => pending);
      // The page shows the Agent's fingerprint beside its own while the owner decides.
      assert.equal(pending.fingerprint, keyFingerprint(parsePairingCode(code).agentKey));
      assert.equal(pending.host, null);
      assert.ok(Date.parse(pending.expiresAt) > Date.now());
      assert.equal((await desktop.status()).pairing, true);
      // History is a device route, so a client can show the conversation so far.
      assert.equal((await desktop.forward(...page("/brain/history"))).status, 409);
      await control(home, "/pairing/answer", "POST", { id: asked.id, allow: true });
      const result = await paired;
      assert.equal(result.fingerprint, keyFingerprint(parsePairingCode(code).agentKey));

      const status = await desktop.forward(...page("/status"));
      assert.equal(status.status, 200);
      assert.equal(status.headers.get("x-content-type-options"), "nosniff");
      assert.equal((await status.json()).app, "formicand-agent");
      // Routes only this machine may use are not there for a device.
      assert.equal((await desktop.forward(...page("/pairing"))).status, 404);
      assert.equal((await desktop.forward(...page("x"))).status, 404);

      // The event stream arrives as it is written, and leaving it keeps the link for other requests.
      const events = await desktop.forward(...page("/brain/events"));
      assert.match(events.headers.get("content-type"), /ndjson/);
      const reader = events.body.getReader();
      const { value } = await reader.read();
      assert.equal(JSON.parse(Buffer.from(value).toString().split("\n")[0]).type, "state");
      await reader.cancel();
      assert.equal((await desktop.forward(...page("/model"))).status, 200);
      assert.deepEqual(await (await desktop.forward(...page("/brain/history"))).json(), { events: [] });
      assert.equal((await desktop.status()).agent.connected, true);

      // After a restart the desktop dials again with the key it kept.
      desktop.close();
      desktop = host();
      assert.equal((await desktop.forward(...page("/status"))).status, 200);
      const again = await desktop.status();
      assert.equal(again.device.fingerprint, fingerprint);
      assert.equal(again.agent.host, null);
      assert.equal(typeof again.agent.version, "string");

      // Forgetting asks the Agent to remove this device as well.
      assert.deepEqual(await desktop.forget(), { removed: true });
      assert.deepEqual((await control(home, "/devices")).devices, []);
      assert.equal((await desktop.status()).agent, null);
      assert.equal((await desktop.forward(...page("/status"))).status, 409);

      // A device the Agent removed hears why when it next tries.
      const second = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
      const pairing = desktop.pair(second.stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]);
      const request2 = await waitFor(async () => (await control(home, "/devices")).request);
      await control(home, "/pairing/answer", "POST", { id: request2.id, allow: true });
      await pairing;
      const [device] = (await control(home, "/devices")).devices;
      await control(home, `/devices/${device.id}`, "DELETE");
      await waitFor(async () => (await desktop.status()).agent.closed);
      const refused = await desktop.forward(...page("/status"));
      assert.equal(refused.status, 502);
      assert.match((await refused.json()).error, /没有配对，或已被移除/);

      // A refused pairing says so, and leaves no Agent recorded.
      desktop.close();
      desktop = host();
      await desktop.forget();
      const third = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
      const denied = assert.rejects(
        desktop.pair(third.stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]),
        /拒绝了这次配对/
      );
      const request3 = await waitFor(async () => (await control(home, "/devices")).request);
      await control(home, "/pairing/answer", "POST", { id: request3.id, allow: false });
      await denied;
      assert.equal((await desktop.status()).agent, null);
    } finally {
      desktop.close();
      service.child.kill("SIGTERM");
      await service.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

/** An Agent on this machine that can be stopped and started again at the same address. */
async function localAgent(root, name) {
  const home = join(root, name);
  const env = {
    ...process.env,
    PATH: "/usr/bin:/bin",
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
  };
  let service;
  return {
    home,
    start: async () => (service = await startService(env)),
    async stop() {
      service?.child.kill("SIGTERM");
      await service?.exited;
      service = undefined;
    },
    devices: async () => (await control(home, "/devices")).devices.map(({ id }) => id)
  };
}

test(
  "an Agent that was off when this device unpaired removes it once it is back, also after a restart",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    const userData = join(root, "desktop");
    const first = await localAgent(root, "one");
    const second = await localAgent(root, "two");
    const storage = fakeStorage();
    const host = (agent) =>
      createPersonalAgentHost({
        userData,
        appRoot: process.cwd(),
        storage,
        hostname: () => "Test Mac",
        agentHome: agent.home
      });
    const leaving = async () =>
      JSON.parse(await readFile(join(userData, "personal-agent.json"), "utf8")).leaving?.length ?? 0;
    let desktop = host(first);
    try {
      await first.start();
      const { fingerprint } = await desktop.identity();
      await desktop.pairLocal();
      await first.stop();
      assert.deepEqual(await desktop.forget(), { removed: false });
      assert.equal((await desktop.status()).agent, null);
      assert.equal(await leaving(), 1);
      desktop.close();
      await first.start();
      assert.deepEqual(await first.devices(), [fingerprint]);
      desktop = host(first);
      // The key store is still locked as the app starts.
      storage.available = false;
      await desktop.start();
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(await first.devices(), [fingerprint]);
      storage.available = true;
      await waitFor(async () => !(await first.devices()).length && !(await leaving()));
      assert.equal((await desktop.status()).agent, null);

      // Paired again before the Agent heard of the leaving, the device stays.
      await desktop.pairLocal();
      await first.stop();
      assert.deepEqual(await desktop.forget(), { removed: false });
      await first.start();
      const joined = desktop.pairLocal();
      // The app may still be starting as the owner pairs.
      await Promise.all([joined, desktop.start()]);
      assert.equal(await leaving(), 0);
      await new Promise((done) => setTimeout(done, 1500));
      assert.deepEqual(await first.devices(), [fingerprint]);
      assert.equal((await desktop.forward(...page("/status"))).status, 200);

      // Pairing with another Agent leaves the one before it.
      desktop.close();
      await second.start();
      desktop = host(second);
      await desktop.pairLocal();
      await waitFor(async () => !(await first.devices()).length && !(await leaving()));
      assert.deepEqual(await second.devices(), [fingerprint]);

      // One that removed the device by itself has nothing left to do.
      await control(second.home, `/devices/${fingerprint}`, "DELETE");
      assert.deepEqual(await desktop.forget(), { removed: true });
      assert.equal(await leaving(), 0);
    } finally {
      desktop.close();
      await Promise.all([first.stop(), second.stop()]);
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("the desktop finds the Agent on this machine and joins it without a code", { skip: !unix }, async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  const userData = join(root, "desktop");
  const env = {
    ...process.env,
    PATH: "/usr/bin:/bin",
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: "0"
  };
  const host = () =>
    createPersonalAgentHost({
      userData,
      appRoot: process.cwd(),
      storage: fakeStorage(),
      hostname: () => "Test Mac",
      agentHome: home
    });
  let desktop = host();
  // Nothing answers yet, so the dialog offers only the code.
  assert.deepEqual(await desktop.local(), { running: false });
  await assert.rejects(desktop.pairLocal(), /没有在运行的 Queen/);
  const service = await startService(env);
  try {
    const found = await desktop.local();
    assert.equal(found.running, true);
    assert.equal(typeof found.version, "string");

    const { fingerprint } = await desktop.identity();
    const result = await desktop.pairLocal();
    // No code and no question: the device is listed at once, under the name it gave.
    const listed = await control(home, "/devices");
    assert.equal(listed.request, null);
    assert.deepEqual(
      listed.devices.map(({ id, name }) => ({ id, name })),
      [{ id: fingerprint, name: "Test Mac" }]
    );
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
    assert.equal(
      result.fingerprint,
      keyFingerprint(parsePairingCode(stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]).agentKey)
    );
    // The Agent also wrote what it answered into its data home, which only this user can write.
    const written = JSON.parse(await readFile(join(home, "local-join.json"), "utf8"));
    assert.equal(keyFingerprint(Buffer.from(written.publicKey, "base64url")), result.fingerprint);
    assert.equal((await stat(join(home, "local-join.json"))).mode & 0o777, 0o600);
    const status = await desktop.status();
    assert.equal(status.agent.host, null);
    assert.equal(status.agent.localReferences, true);
    const note = join(root, "selection.txt");
    await writeFile(note, "initial");
    await assert.rejects(desktop.reference({ fingerprint: "stale", path: note }), /无法引用/);
    const original = await desktop.reference({ fingerprint: result.fingerprint, path: note });
    assert.match(original.path, /^references\/[0-9a-f-]{36}$/);
    assert.equal(original.reference, true);
    assert.ok(!JSON.stringify(original).includes(root));
    await writeFile(note, "new text");
    const preview = await desktop.forward(
      ...page("/brain/preview?" + new URLSearchParams({ path: original.path }), {
        headers: { "x-formicand-agent": result.fingerprint }
      })
    );
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).text, "new text");
    for (const endpoint of ["/brain/paths?q=missing%2F", "/brain/preview?path=work%2Fmissing.md"]) {
      const absent = await desktop.forward(...page(endpoint));
      assert.equal(absent.status, 400);
      const body = await absent.text();
      assert.ok(!body.includes(home));
      assert.match(body, /重新选择/);
    }
    const rejected = await desktop.forward(
      ...page("/brain/local-reference", {
        method: "POST",
        body: JSON.stringify({ path: note, publicKey: written.publicKey })
      })
    );
    assert.equal(rejected.status, 404);
    const stale = await desktop.forward(
      ...page("/brain/files?name=wrong.txt", {
        method: "POST",
        headers: { "x-formicand-agent": "old" },
        body: "not sent"
      })
    );
    assert.equal(stale.status, 409);
    const copy = await (
      await desktop.forward(...page("/brain/files?name=Dockerfile", { method: "POST", body: "FROM scratch" }))
    ).json();
    assert.match(copy.path, /^uploads\//);
    const read = await desktop.forward(...page("/brain/preview?" + new URLSearchParams({ path: copy.path })));
    assert.equal((await read.json()).text, "FROM scratch");
    assert.equal(status.agent.connected, true);
    assert.equal((await desktop.forward(...page("/status"))).status, 200);
    // A device cannot add another one over its link.
    assert.equal((await desktop.forward(...page("/devices", { method: "POST", body: "{}" }))).status, 404);

    // Joining again keeps the one device, and a restarted desktop dials loopback with what it kept.
    await desktop.pairLocal();
    assert.equal((await control(home, "/devices")).devices.length, 1);
    desktop.close();
    desktop = host();
    assert.equal((await desktop.forward(...page("/status"))).status, 200);

    // The route checks what it is given.
    const refuse = async (body, pattern) => {
      const answer = await new Promise((done, fail) => {
        const outgoing = request(
          { socketPath: join(home, "agent.sock"), path: "/devices", method: "POST" },
          (response) => {
            let text = "";
            response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
            response.on("end", () => done({ status: response.statusCode, body: JSON.parse(text) }));
          }
        );
        outgoing.once("error", fail);
        outgoing.end(JSON.stringify(body));
      });
      assert.equal(answer.status, 400);
      assert.match(answer.body.error, pattern);
    };
    await refuse({ publicKey: key.slice(0, 20), name: "x" }, /publicKey/);
    await refuse({ publicKey: `${key}=`, name: "x" }, /publicKey/);
    await refuse({ publicKey: key, name: "a\u202eb" }, /设备名/);
    await refuse({ publicKey: key }, /设备名/);
    assert.equal((await control(home, "/devices")).devices.length, 1);
  } finally {
    desktop.close();
    service.child.kill("SIGTERM");
    await service.exited;
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "the desktop joins on this machine only an Agent that can and that is this user's own",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    // Something else answering on the channel: what it says is set per case.
    let answers;
    const server = createServer((incoming, response) => {
      const answer = answers[incoming.url];
      if (answer === "hang") return;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    });
    await new Promise((done) => server.listen(join(home, "agent.sock"), done));
    const desktop = createPersonalAgentHost({
      userData: join(root, "desktop"),
      appRoot: process.cwd(),
      storage: fakeStorage(),
      hostname: () => "Test Mac",
      agentHome: home
    });
    const status = { app: "formicand-agent", version: "0.1.0", features: ["chat", "devices"] };
    const joined = {
      device: { id: "x", name: "Test Mac" },
      agent: { publicKey: key, fingerprint: "x" },
      port: 9
    };
    try {
      // An Agent too old to add this device is left to the pairing code.
      answers = { "/status": status };
      assert.deepEqual(await desktop.local(), { running: false });
      answers = { "/status": { ...status, features: [...status.features, "local-join"] } };
      assert.equal((await desktop.local()).running, true);

      // Leaving the dialog stops a join the Agent has not answered, and the next one can start.
      answers["/devices"] = "hang";
      const waiting = desktop.pairLocal();
      setTimeout(() => desktop.cancelPairing(), 50);
      await assert.rejects(waiting, { name: "AbortError" });

      // An answer the Agent did not also write into its data home is not this user's Agent.
      answers["/devices"] = joined;
      await assert.rejects(desktop.pairLocal(), /不是这台电脑上你自己的/);
      await writeFile(join(home, "local-join.json"), JSON.stringify({ publicKey: key, port: 10 }));
      await assert.rejects(desktop.pairLocal(), /不是这台电脑上你自己的/);
      answers["/devices"] = { ...joined, port: 0 };
      await assert.rejects(desktop.pairLocal(), /连接信息无效/);
      assert.equal((await desktop.status()).agent, null);
    } finally {
      desktop.close();
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("a link asked for while the key store is slow is not made once the device closed", async (t) => {
  const queen = await queenSide(t);
  const device = keyPair();
  const { id } = await queen.devices.add(device.raw, "Mac");
  const root = await shortRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "personal-agent.json");
  const text = (raw) => Buffer.from(raw).toString("base64url");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      device: { publicKey: text(device.raw), fingerprint: keyFingerprint(device.raw), ciphertext: "sealed" },
      agent: {
        publicKey: text(queen.key.raw),
        fingerprint: keyFingerprint(queen.key.raw),
        host: "127.0.0.1",
        port: queen.links.port,
        pairedAt: "2026-12-01T00:00:00.000Z"
      }
    })
  );
  const raw = device.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const asked = Promise.withResolvers();
  const unlocked = Promise.withResolvers();
  const make = () =>
    createPairedDevice({
      file,
      key: {
        seal: async (secret) => secret,
        open: async () => {
          asked.resolve();
          await unlocked.promise;
          return text(raw);
        }
      },
      agentHome: join(root, "agent")
    });
  const paired = make();
  const starting = Promise.resolve(paired.start()).catch(() => {});
  await asked.promise;
  paired.close();
  unlocked.resolve();
  await starting;
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(queen.links.linkOf(id), undefined);
  // The same record does link while the device stays open.
  const open = make();
  t.after(() => open.close());
  await open.start();
  await waitFor(() => queen.links.linkOf(id));
});

test("a device key is not made without a working system key store", async () => {
  const root = await shortRoot();
  try {
    const storage = fakeStorage();
    storage.available = false;
    const desktop = createPersonalAgentHost({ userData: root, appRoot: process.cwd(), storage });
    await assert.rejects(desktop.identity(), /系统密钥存储不可用/);
    // Linux reports working encryption with a fixed key when there is no keyring.
    storage.available = true;
    const linux = createPersonalAgentHost({
      userData: root,
      appRoot: process.cwd(),
      storage,
      linuxKeyring: true
    });
    await assert.rejects(linux.identity(), /系统密钥存储不可用/);
    await assert.rejects(desktop.pair("formicand-agent://pair?v=1"), /公钥不完整/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only a request with the window's capability reaches the personal Agent route", async () => {
  const transport = createSessionTransport({ getSelected: () => undefined, requestToken: () => undefined });
  const nonce = transport.rotate();
  const forwarded = [];
  const handler = createBundledWebHandler({
    root: "/nonexistent",
    getOrigin: () => "http://127.0.0.1:4100",
    fetch: () => Promise.resolve(new Response("network")),
    route: personalAgentRoute({
      verify: (request) => transport.verify(request),
      forward: (_request, url) => {
        forwarded.push(url.pathname);
        return new Response("agent");
      }
    })
  });
  const get = (path, headers = {}) => handler(new Request(`http://127.0.0.1:4100${path}`, { headers }));
  assert.equal((await get("/personal-agent/status")).status, 403);
  assert.equal(
    (await get("/personal-agent/status", { "x-formicand-desktop-nonce": "0".repeat(64) })).status,
    403
  );
  assert.equal(
    await (await get("/personal-agent/status", { "x-formicand-desktop-nonce": nonce })).text(),
    "agent"
  );
  // Other origins and paths go on as before.
  assert.equal(
    await (await handler(new Request("http://127.0.0.1:9/personal-agent/status"))).text(),
    "network"
  );
  assert.equal(await (await get("/api/x")).text(), "network");
  assert.equal(await (await get("/personal-agentx")).text(), "network");
  assert.equal((await get("/personal-agent")).status, 403);
  assert.deepEqual(forwarded, ["/personal-agent/status"]);
});

test("a record or key that can no longer be used is set aside by a reset", async () => {
  const root = await shortRoot();
  try {
    const storage = fakeStorage();
    let retries = 0;
    storage.retry = () => (retries += 1);
    const desktop = createPersonalAgentHost({ userData: root, appRoot: process.cwd(), storage });
    const { fingerprint } = await desktop.identity();
    // A helper that failed earlier is started again before the key is first used.
    assert.equal(retries, 1);

    // The system store no longer opens the key, as after a keychain reset.
    const later = createPersonalAgentHost({ userData: root, appRoot: process.cwd(), storage });
    storage.decryptString = () => Promise.reject(new Error("bad decrypt"));
    await assert.rejects(later.identity(), /已无法解密，请重置这台设备的配对/);
    await later.reset();
    storage.decryptString = (bytes) => Promise.resolve(bytes.toString().slice("sealed:".length));
    assert.notEqual((await later.identity()).fingerprint, fingerprint);
    assert.equal((await readdir(root)).filter((name) => name.includes(".reset-")).length, 1);

    // A damaged record says so in the status instead of failing it.
    await writeFile(join(root, "personal-agent.json"), "{");
    const heard = [];
    const last = createPersonalAgentHost({
      userData: root,
      appRoot: process.cwd(),
      storage,
      onComputers: (computers) => heard.push([computers.known, computers.others])
    });
    const status = await last.status();
    assert.match(status.problem, /已损坏，请重置/);
    // Who the other computers are cannot be read either; after the reset it is known that there are none.
    assert.equal((await last.computers()).known, false);
    await last.reset();
    assert.deepEqual(heard.at(-1), [true, []]);
    assert.deepEqual(await last.status(), { device: null, agent: null, pairing: false });

    // The key store is locked: nobody can be reached, and unpairing still leaves nobody.
    await last.identity();
    const record = JSON.parse(await readFile(join(root, "personal-agent.json"), "utf8"));
    const agent = {
      publicKey: record.device.publicKey,
      fingerprint: "f",
      host: "127.0.0.1",
      port: 1,
      pairedAt: "2026-12-24"
    };
    await writeFile(join(root, "personal-agent.json"), JSON.stringify({ ...record, agent }));
    storage.decryptString = () =>
      Promise.reject(Object.assign(new Error("locked"), { code: "keychain_helper_failed" }));
    const locked = createPersonalAgentHost({
      userData: root,
      appRoot: process.cwd(),
      storage,
      onComputers: (computers) => heard.push([computers.known, computers.others])
    });
    await assert.rejects(locked.start(), /暂时无法读取/);
    assert.equal((await locked.computers()).known, false);
    heard.length = 0;
    await locked.forget();
    assert.deepEqual(heard.at(-1), [true, []]);
    locked.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
