import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Devices } from "../dist/agent/devices.js";
import { linkExchange, linkRequest } from "../dist/src/kit/link/http.js";
import { acceptLink, dialLink, LinkError, MAX_STREAM_BUFFER, parseHello } from "../dist/src/kit/link/link.js";
import { allowedPeer } from "../dist/src/kit/link/listener.js";
import {
  CipherState,
  Initiator,
  keyFingerprint,
  NoiseError,
  privateKeyFromRaw,
  rawPublicKey,
  Responder
} from "../dist/src/kit/link/noise.js";

// The published vector for this suite, from cacophony (public domain):
// https://github.com/haskell-cryptography/cacophony/blob/master/vectors/cacophony.txt
const vector = JSON.parse(await readFile("test/fixtures/noise-ik-25519-aesgcm-sha256.json", "utf8"));
const hex = (value) => Buffer.from(value, "hex");

test("the handshake and transport match the published Noise IK vector byte for byte", () => {
  const initiator = new Initiator({
    prologue: hex(vector.init_prologue),
    staticKey: privateKeyFromRaw(hex(vector.init_static)),
    ephemeralKey: privateKeyFromRaw(hex(vector.init_ephemeral)),
    remoteStatic: hex(vector.init_remote_static)
  });
  const responder = new Responder({
    prologue: hex(vector.resp_prologue),
    staticKey: privateKeyFromRaw(hex(vector.resp_static)),
    ephemeralKey: privateKeyFromRaw(hex(vector.resp_ephemeral))
  });
  const [first, second, ...rest] = vector.messages;
  const one = initiator.writeFirst(hex(first.payload));
  assert.equal(one.toString("hex"), first.ciphertext);
  const read = responder.readFirst(one);
  assert.equal(read.payload.toString("hex"), first.payload);
  assert.deepEqual(read.remoteStatic, rawPublicKey(privateKeyFromRaw(hex(vector.init_static))));

  const { message: two, transport: responderSide } = responder.writeSecond(hex(second.payload));
  assert.equal(two.toString("hex"), second.ciphertext);
  const { payload, transport: initiatorSide } = initiator.readSecond(two);
  assert.equal(payload.toString("hex"), second.payload);
  assert.equal(initiatorSide.hash.toString("hex"), vector.handshake_hash);
  assert.equal(responderSide.hash.toString("hex"), vector.handshake_hash);

  rest.forEach((message, index) => {
    const [from, to] = index % 2 === 0 ? [initiatorSide, responderSide] : [responderSide, initiatorSide];
    const sealed = from.send.encrypt(hex(message.payload));
    assert.equal(sealed.toString("hex"), message.ciphertext, `transport message ${index}`);
    assert.equal(to.receive.decrypt(sealed).toString("hex"), message.payload);
  });
});

function keyPair() {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, raw: rawPublicKey(privateKey) };
}

test("a changed byte, the wrong Agent key, a replay or a step out of order is refused", () => {
  const agent = keyPair();
  const device = keyPair();
  const first = () =>
    new Initiator({
      prologue: Buffer.alloc(0),
      staticKey: device.privateKey,
      remoteStatic: agent.raw
    }).writeFirst(Buffer.from("hi"));
  const responder = () => new Responder({ prologue: Buffer.alloc(0), staticKey: agent.privateKey });

  for (const at of [40, 70, 90]) {
    const changed = first();
    changed[at] ^= 1;
    assert.throws(() => responder().readFirst(changed), NoiseError, `byte ${at}`);
  }
  const stranger = keyPair();
  const toStranger = new Initiator({
    prologue: Buffer.alloc(0),
    staticKey: device.privateKey,
    remoteStatic: stranger.raw
  }).writeFirst(Buffer.from("hi"));
  assert.throws(() => responder().readFirst(toStranger), NoiseError);
  // A different prologue is a different protocol.
  assert.throws(
    () => new Responder({ prologue: Buffer.from("x"), staticKey: agent.privateKey }).readFirst(first()),
    NoiseError
  );
  const out = responder();
  assert.throws(() => out.writeSecond(Buffer.alloc(0)), /顺序/);

  const key = Buffer.alloc(32, 7);
  const sealed = new CipherState(key).encrypt(Buffer.from("once"));
  const receiver = new CipherState(key);
  assert.equal(receiver.decrypt(sealed).toString(), "once");
  // The receiver's nonce moved on, so the same message again does not open.
  assert.throws(() => receiver.decrypt(sealed), NoiseError);
});

test("only this machine and tailnet addresses may connect", () => {
  for (const address of [
    "127.0.0.1",
    "127.8.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "fd7a:115c:a1e0::1",
    "::ffff:100.100.1.2"
  ])
    assert.ok(allowedPeer(address), address);
  for (const address of [
    undefined,
    "",
    "10.0.0.2",
    "192.168.1.5",
    "100.128.0.1",
    "100.63.255.255",
    "fe80::1",
    "fd7a:115c:a1e1::1",
    "::ffff:8.8.8.8"
  ])
    assert.ok(!allowedPeer(address), String(address));
});

const cli = resolve("dist/agent/cli.js");
const unix = process.platform !== "win32";
// A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
const shortRoot = () => mkdtemp(unix ? "/tmp/fa-" : join(tmpdir(), "fa-"));

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) resolve({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => reject(new Error(`serve exited with ${code}: ${output}`)));
  });
}

function control(home, path, method = "GET", body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        socketPath: join(home, "agent.sock"),
        path,
        method,
        headers: payload === undefined ? {} : { "content-type": "application/json" }
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
      }
    );
    outgoing.once("error", reject);
    outgoing.end(payload);
  });
}

async function pairCode(env) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
  const code = new URL(stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]);
  return {
    agentKey: Buffer.from(code.searchParams.get("k"), "base64url"),
    token: code.searchParams.get("t"),
    port: Number(code.searchParams.get("p"))
  };
}

const nextEvent = (emitter, name) => new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

async function waitFor(check) {
  for (let tries = 0; tries < 100; tries += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}

test(
  "a device pairs once the owner allows it, then reaches the Agent's routes over its link",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    // Tailscale is connected but has no addresses to bind here: the Agent listens on loopback only.
    await writeFile(
      join(root, "tailscale"),
      `#!/bin/sh\n/bin/cat <<'JSON'\n${JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.example.ts.net.", TailscaleIPs: [] } })}\nJSON\n`
    );
    await chmod(join(root, "tailscale"), 0o755);
    const home = join(root, "home");
    const env = {
      ...process.env,
      PATH: root,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: "0"
    };
    const service = await startService(env);
    const links = [];
    const dial = async (options) => {
      const result = await dialLink({ host: "127.0.0.1", ...options });
      links.push(result.link);
      return result;
    };
    try {
      const code = await pairCode(env);
      assert.ok(code.port > 0);
      const phone = keyPair();
      const { link, welcome } = await dial({
        port: code.port,
        agentKey: code.agentKey,
        deviceKey: phone.privateKey,
        hello: { name: "iPhone 16 Pro", token: code.token }
      });
      assert.equal(welcome.state, "pending");
      // Nothing is answered while the owner has not decided.
      await assert.rejects(linkRequest(link, { path: "/status" }));

      const { body: waiting } = await control(home, "/devices");
      assert.deepEqual(waiting.devices, []);
      assert.equal(waiting.request.name, "iPhone 16 Pro");
      assert.equal(waiting.request.fingerprint, keyFingerprint(phone.raw));

      // The token is spent: a second device with the same code is turned away.
      const other = keyPair();
      await assert.rejects(
        dial({
          port: code.port,
          agentKey: code.agentKey,
          deviceKey: other.privateKey,
          hello: { name: "x", token: code.token }
        }),
        /另一台设备正在等待确认/
      );

      const paired = nextEvent(link, "control");
      assert.deepEqual(
        (await control(home, "/pairing/answer", "POST", { id: waiting.request.id, allow: true })).body,
        {
          answered: true
        }
      );
      assert.deepEqual(await paired, [{ type: "paired" }]);
      const status = await linkRequest(link, { path: "/status" });
      assert.equal(status.status, 200);
      assert.equal(JSON.parse(status.text).app, "formicand-agent");
      // Several requests share the link at once.
      const many = await Promise.all(
        Array.from({ length: 8 }, () => linkRequest(link, { path: "/devices" }))
      );
      assert.ok(many.every((answer) => answer.status === 200));
      // Pointing the model elsewhere from a device needs the key for it; the saved key never follows.
      const moved = await linkRequest(link, {
        method: "PUT",
        path: "/model",
        body: { baseUrl: "https://elsewhere.example/v1", model: "m", api: "openai-completions" }
      });
      assert.equal(moved.status, 400);
      assert.equal(JSON.parse(moved.text).field, "apiKey");
      const tested = await linkRequest(link, {
        method: "POST",
        path: "/model/test",
        body: { baseUrl: "https://elsewhere.example/v1", model: "m", api: "openai-completions" }
      });
      assert.equal(tested.status, 400);
      assert.equal(JSON.parse(tested.text).field, "apiKey");
      const models = await linkRequest(link, {
        method: "POST",
        path: "/model/list",
        body: { baseUrl: "https://elsewhere.example/v1", api: "openai-completions" }
      });
      assert.equal(models.status, 400);
      assert.equal(JSON.parse(models.text).field, "apiKey");
      // Pairing stays with this machine.
      assert.equal((await linkRequest(link, { method: "POST", path: "/pairing" })).status, 404);
      assert.equal(
        (await linkRequest(link, { method: "POST", path: "/pairing/answer", body: { id: "x", allow: true } }))
          .status,
        404
      );

      const { body: listed } = await control(home, "/devices");
      assert.equal(listed.request, null);
      assert.equal(listed.devices.length, 1);
      assert.equal(listed.devices[0].name, "iPhone 16 Pro");
      assert.equal(listed.devices[0].id, keyFingerprint(phone.raw));
      assert.equal(listed.devices[0].publicKey, undefined);
      assert.equal((await stat(join(home, "devices.json"))).mode & 0o777, 0o600);

      // The same code cannot pair anyone else; a device with no code and no pairing is turned away.
      await assert.rejects(
        dial({
          port: code.port,
          agentKey: code.agentKey,
          deviceKey: other.privateKey,
          hello: { name: "x", token: code.token }
        }),
        /配对码不对、已用过或已过期/
      );
      await assert.rejects(
        dial({ port: code.port, agentKey: code.agentKey, deviceKey: other.privateKey, hello: { name: "x" } }),
        /没有配对/
      );
      // A code naming another Agent's key gets no answer at all.
      await assert.rejects(
        dial({ port: code.port, agentKey: keyPair().raw, deviceKey: phone.privateKey, hello: { name: "x" } }),
        /公钥和这台 Queen 不符/
      );

      // One address cannot hold every handshake slot: its fifth waiting connection is dropped at once.
      const idle = [];
      for (let count = 0; count < 4; count += 1) {
        const socket = connect({ host: "127.0.0.1", port: code.port });
        socket.on("error", () => {});
        idle.push(socket);
        await new Promise((resolve) => socket.once("connect", resolve));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      const fifth = connect({ host: "127.0.0.1", port: code.port });
      fifth.on("error", () => {});
      await new Promise((resolve) => fifth.once("close", resolve));
      for (const socket of idle) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The paired device comes back with its key alone.
      const again = await dial({
        port: code.port,
        agentKey: code.agentKey,
        deviceKey: phone.privateKey,
        hello: { name: "iPhone 16 Pro" }
      });
      assert.equal(again.welcome.state, "ready");
      assert.equal(again.welcome.version, JSON.parse(status.text).version);
      // An event stream stays open on its stream while other requests go by.
      const events = again.link.openStream();
      events.end("GET /brain/events HTTP/1.1\r\nHost: agent\r\n\r\n");
      const firstEvent = await new Promise((resolve) => {
        let text = "";
        events.setEncoding("utf8").on("data", (chunk) => {
          text += chunk;
          if (text.includes("\n{")) resolve(text);
        });
      });
      assert.match(firstEvent, /^HTTP\/1\.1 200[\s\S]*"type":"state"/);
      events.destroy();
      assert.equal((await linkRequest(again.link, { path: "/brain" })).status, 200);

      // A device the owner turns down hears why.
      const laptop = keyPair();
      const second = await pairCode(env);
      const asking = await dial({
        port: second.port,
        agentKey: second.agentKey,
        deviceKey: laptop.privateKey,
        hello: { name: "Laptop", token: second.token }
      });
      const { body: request2 } = await waitFor(async () => {
        const answer = await control(home, "/devices");
        return answer.body.request && answer;
      });
      const refused = nextEvent(asking.link, "control");
      await control(home, "/pairing/answer", "POST", { id: request2.request.id, allow: false });
      assert.deepEqual(await refused, [{ type: "closed", reason: "Queen 拒绝了这次配对" }]);
      assert.equal((await control(home, "/devices")).body.devices.length, 1);

      // Removing a device drops its open links at once, and it cannot come back.
      const dropped = nextEvent(again.link, "control");
      const removed = await linkRequest(link, {
        method: "DELETE",
        path: `/devices/${keyFingerprint(phone.raw)}`
      });
      assert.equal(removed.status, 200);
      assert.deepEqual(await dropped, [{ type: "closed", reason: "这台设备已被移除" }]);
      await assert.rejects(
        dial({
          port: code.port,
          agentKey: code.agentKey,
          deviceKey: phone.privateKey,
          hello: { name: "iPhone 16 Pro" }
        }),
        /没有配对/
      );
      assert.equal((await control(home, "/devices/0000-0000-0000-0000", "DELETE")).status, 404);
    } finally {
      for (const link of links) link.close();
      service.child.kill("SIGKILL");
      await service.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  "without a window the owner allows a device from the terminal and manages devices there",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    const home = join(root, "home");
    const env = {
      ...process.env,
      PATH: root,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: ""
    };
    const service = await startService(env);
    let link;
    try {
      const pairing = spawn(process.execPath, [cli, "pair", "--wait"], {
        env,
        stdio: ["pipe", "pipe", "pipe"]
      });
      let printed = "";
      let asked = "";
      pairing.stdout.setEncoding("utf8").on("data", (chunk) => (printed += chunk));
      pairing.stderr.setEncoding("utf8").on("data", (chunk) => (asked += chunk));
      const finished = new Promise((resolve) => pairing.once("exit", resolve));
      await waitFor(() => printed.includes("等待设备请求配对"));
      const code = new URL(printed.match(/^formicand-agent:\/\/pair\?\S+$/m)[0]);
      const laptop = keyPair();
      const dialed = await dialLink({
        host: "127.0.0.1",
        port: Number(code.searchParams.get("p")),
        agentKey: Buffer.from(code.searchParams.get("k"), "base64url"),
        deviceKey: laptop.privateKey,
        hello: { name: "Work Laptop", token: code.searchParams.get("t") }
      });
      link = dialed.link;
      await waitFor(() => asked.includes("允许配对？"));
      assert.match(asked, new RegExp(`Work Laptop 请求配对\\n设备指纹：${keyFingerprint(laptop.raw)}`));
      const paired = nextEvent(link, "control");
      pairing.stdin.end("y\n");
      assert.equal(await finished, 0);
      assert.match(printed, /已允许 Work Laptop/);
      assert.deepEqual(await paired, [{ type: "paired" }]);

      const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env });
      const { stdout: listed } = await run("devices");
      assert.match(listed, new RegExp(`^Work Laptop\\n  指纹 ${keyFingerprint(laptop.raw)}  配对于 `));
      await assert.rejects(run("devices", "remove", "nope"), /指纹格式不对/);
      const own = keyFingerprint(laptop.raw);
      assert.match((await run("devices", "rename", own, "公司", "电脑")).stdout, /现在叫 公司 电脑/);
      assert.match((await run("devices")).stdout, /^公司 电脑\n/);
      assert.match((await run("devices", "rename", own)).stdout, /现在叫 Work Laptop/);
      await assert.rejects(run("devices", "rename", own, "名".repeat(65)), /1 到 64 个字/);
      await assert.rejects(run("devices", "rename", "0000-0000-0000-0000", "x"), /没有这台设备/);
      const dropped = nextEvent(link, "control");
      assert.match((await run("devices", "remove", keyFingerprint(laptop.raw))).stdout, /已移除/);
      assert.deepEqual(await dropped, [{ type: "closed", reason: "这台设备已被移除" }]);
      assert.equal((await run("devices")).stdout, "还没有已配对设备\n");
    } finally {
      link?.close();
      service.child.kill("SIGKILL");
      await service.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

test(
  "a server hears only which computers may work in it, and reaches neither them nor the Agent",
  { skip: !unix },
  async () => {
    const root = await shortRoot();
    const home = join(root, "home");
    const env = {
      ...process.env,
      PATH: root,
      FORMICAND_AGENT_HOME: home,
      FORMICAND_AGENT_SECRET_STORE: "file",
      FORMICAND_AGENT_MODEL_CATALOG_URL: "",
      FORMICAND_AGENT_LINK_PORT: "0"
    };
    let service = await startService(env);
    const links = [];
    const dial = async (code, key, hello) => {
      const result = await dialLink({
        host: "127.0.0.1",
        port: code.port,
        agentKey: code.agentKey,
        deviceKey: key.privateKey,
        hello: { node: 1, ...hello }
      });
      links.push(result.link);
      return result;
    };
    /** The first line of a device's directory: what it hears right away. */
    const directory = async (link) => {
      const { status, body } = await linkExchange(link, { path: "/computers" });
      assert.equal(status, 200);
      const [line] = await nextEvent(body.setEncoding("utf8"), "data");
      body.destroy();
      return JSON.parse(line);
    };
    const pair = async (key, hello) => {
      const code = await pairCode(env);
      const result = await dial(code, key, { ...hello, token: code.token });
      const { body } = await control(home, "/devices");
      const paired = nextEvent(result.link, "control");
      await control(home, "/pairing/answer", "POST", { id: body.request.id, allow: true });
      await paired;
      return { ...result, code, request: body.request };
    };
    try {
      const mac = keyPair();
      const box = keyPair();
      const macId = keyFingerprint(mac.raw);
      const boxId = keyFingerprint(box.raw);
      const laptop = await pair(mac, { name: "Mac" });
      assert.equal(laptop.request.kind, undefined);
      assert.equal(laptop.welcome.kind, undefined);
      const server = await pair(box, { name: "box", kind: "server" });
      // The owner is told what is asking before letting it in.
      assert.equal(server.request.kind, "server");
      assert.equal(server.welcome.kind, "server");
      const { body: listed } = await control(home, "/devices");
      assert.deepEqual(
        listed.devices.map(({ name, kind, online }) => [name, kind, online]),
        [
          ["Mac", undefined, true],
          ["box", "server", true]
        ]
      );
      const { stdout } = await promisify(execFile)(process.execPath, [cli, "devices"], { env });
      assert.match(stdout, /^box（服务器）$/m);
      assert.match(stdout, /^Mac$/m);

      // A computer with a client is told where the server is; the server only who may come in.
      for (const [link, port] of [
        [laptop.link, 40001],
        [server.link, 40002]
      ]) {
        const said = await linkRequest(link, { method: "PUT", path: "/computers/self", body: { port } });
        assert.equal(said.status, 200);
      }
      const publicKey = (key) => key.raw.toString("base64url");
      assert.deepEqual(await directory(laptop.link), {
        name: "Mac",
        computers: [
          {
            id: boxId,
            name: "box",
            publicKey: publicKey(box),
            kind: "server",
            host: "127.0.0.1",
            port: 40002
          }
        ],
        online: [boxId]
      });
      assert.deepEqual(await directory(server.link), {
        computers: [{ id: macId, name: "Mac", publicKey: publicKey(mac) }],
        online: []
      });
      const odd = await linkRequest(server.link, {
        method: "PUT",
        path: "/computers/self",
        body: { port: "22" }
      });
      assert.equal(odd.status, 400);
      // Nobody works in another computer by way of the Agent any more.
      assert.equal((await linkRequest(laptop.link, { path: `/computers/${boxId}/api/state` })).status, 404);

      const refusedOn = async (link) => {
        for (const [method, path, body] of [
          ["GET", `/computers/${macId}/api/state`],
          ["GET", `/computers/${boxId}/api/state`],
          ["GET", "/devices"],
          ["DELETE", `/devices/${macId}`],
          ["PUT", `/devices/${macId}/name`, { name: "x" }],
          ["PUT", `/devices/${boxId}/name`, { name: "x" }],
          ["GET", `/devices/${macId}/resources`],
          ["GET", "/brain/history"],
          ["GET", "/brain/tool-image?runId=turn&callId=call&index=0"],
          ["GET", "/brain/events"],
          ["POST", "/brain/messages", { text: "hi" }],
          ["GET", "/model"],
          ["PUT", "/model", { model: "m" }],
          ["GET", "/memory"],
          ["GET", "/profile"],
          ["GET", "/proposals"],
          ["GET", "/search"],
          ["POST", "/update/install"],
          ["POST", "/pairing"],
          ["GET", "/status?x=1"]
        ]) {
          const answer = await linkRequest(link, { method, path, ...(body ? { body } : {}) });
          assert.equal(answer.status, 404, `${method} ${path}`);
          assert.equal(JSON.parse(answer.text).error, "没有这个接口", `${method} ${path}`);
        }
        assert.equal((await linkRequest(link, { path: "/status" })).status, 200);
      };
      await refusedOn(server.link);

      // It stays a server whatever it says next time, also after the Agent restarts.
      service.child.kill("SIGTERM");
      await service.exited;
      service = await startService(env);
      const { port } = await pairCode(env);
      const back = await dial({ ...server.code, port }, box, { name: "box" });
      assert.equal(back.welcome.state, "ready");
      assert.equal(back.welcome.kind, "server");
      await refusedOn(back.link);
      // One let in as a computer keeps what it may do as well: the record decides, not the hello.
      await assert.rejects(dial({ ...laptop.code, port }, mac, { name: "Mac", kind: "server" }), /版本太旧/);

      // It may take its leave.
      const left = await linkRequest(back.link, { method: "DELETE", path: `/devices/${boxId}` });
      assert.equal(left.status, 200);
      assert.deepEqual(
        (await control(home, "/devices")).body.devices.map(({ name }) => name),
        ["Mac"]
      );
    } finally {
      for (const link of links) link.close();
      service.child.kill("SIGKILL");
      await service.exited;
      await rm(root, { recursive: true, force: true });
    }
  }
);

test("a server does not join an Agent that would take it for a computer with a client", async () => {
  const pending = { v: 1, state: "pending", expiresAt: new Date().toISOString() };
  for (const welcome of [pending, { v: 1, state: "ready", version: "0.1.0" }]) {
    const agent = await agentSide(() => welcome);
    const dial = (kind) =>
      dialLink({
        host: "127.0.0.1",
        port: agent.port,
        agentKey: agent.key.raw,
        deviceKey: keyPair().privateKey,
        hello: { name: "box", token: "t", ...(kind ? { kind } : {}) }
      });
    try {
      await assert.rejects(dial("server"), /先升级 Queen/);
      // It hung up, so an owner who is being asked no longer is.
      await waitFor(() => agent.sockets[0].destroyed);
      const { link } = await dial();
      link.close();
    } finally {
      agent.close();
    }
  }
});

test("a kind of device this Agent does not know is refused, and a record of one is not read as a computer", async () => {
  assert.equal(parseHello(Buffer.from(JSON.stringify({ v: 1, name: "a", kind: "server" }))).kind, "server");
  assert.throws(() => parseHello(Buffer.from(JSON.stringify({ v: 1, name: "a", kind: "phone" }))), LinkError);
  const root = await shortRoot();
  try {
    const devices = new Devices(root);
    await devices.open();
    const box = keyPair();
    await devices.add(box.raw, "box", "server");
    // Adding it again renames it and leaves it a server.
    assert.equal((await devices.add(box.raw, "box 2")).kind, "server");
    const file = join(root, "devices.json");
    const saved = await readFile(file, "utf8");
    assert.equal(JSON.parse(saved).devices[0].kind, "server");
    await writeFile(file, saved.replace('"server"', '"phone"'));
    await assert.rejects(new Devices(root).open(), /记录损坏/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the owner's name for a device outlasts pairing again and a restart, until it is cleared", async () => {
  const root = await shortRoot();
  try {
    const devices = new Devices(root);
    await devices.open();
    const mac = keyPair();
    const { id } = await devices.add(mac.raw, "MacBook-Pro-3.local");
    assert.equal((await devices.rename(id, "家里的 Mac")).name, "家里的 Mac");
    // It pairs again under a host name that has changed meanwhile.
    assert.equal((await devices.add(mac.raw, "MacBook-Pro-4.local")).name, "家里的 Mac");
    const again = new Devices(root);
    await again.open();
    assert.equal(again.list()[0].name, "家里的 Mac");
    const cleared = await again.rename(id, undefined);
    assert.equal(cleared.name, "MacBook-Pro-4.local");
    assert.equal(cleared.hostName, undefined);
    assert.equal((await again.add(mac.raw, "MacBook-Pro-5.local")).name, "MacBook-Pro-5.local");
    assert.equal(await again.rename("0000-0000-0000-0000", "x"), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** An Agent side in this process: each connection runs acceptLink with `decide`. */
async function agentSide(decide, onAccepted = () => {}) {
  const key = keyPair();
  const sockets = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    acceptLink(socket, { staticKey: key.privateKey, decide }).then(onAccepted);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { key, sockets, port: server.address().port, close: () => server.close() };
}

test("a device that leaves while the Agent decides gets no link left open", async () => {
  let release;
  const accepted = [];
  const agent = await agentSide(
    () => new Promise((resolve) => (release = () => resolve({ v: 1, state: "ready", version: "t" }))),
    (result) => accepted.push(result)
  );
  try {
    const dialing = dialLink({
      host: "127.0.0.1",
      port: agent.port,
      agentKey: agent.key.raw,
      deviceKey: keyPair().privateKey,
      hello: { name: "x" }
    });
    await waitFor(() => release);
    agent.sockets[0].resetAndDestroy();
    await waitFor(() => agent.sockets[0].destroyed);
    release();
    await assert.rejects(dialing);
    await waitFor(() => accepted.length === 1);
    assert.equal(accepted[0], undefined);
  } finally {
    agent.close();
  }
});

test("a refused device is dropped even if it never closes its side", async () => {
  const agent = await agentSide(() => ({ v: 1, state: "refused", reason: "no" }));
  try {
    await assert.rejects(
      dialLink({
        host: "127.0.0.1",
        port: agent.port,
        agentKey: agent.key.raw,
        deviceKey: keyPair().privateKey,
        hello: { name: "x" }
      }),
      /no/
    );
    // A raw client that keeps its half open after sending a valid first message.
    const raw = connect({ host: "127.0.0.1", port: agent.port, allowHalfOpen: true });
    const device = keyPair();
    const { Initiator: Start } = await import("../dist/src/kit/link/noise.js");
    const first = new Start({
      prologue: Buffer.from("formicand-agent-link/1"),
      staticKey: device.privateKey,
      remoteStatic: agent.key.raw
    }).writeFirst(Buffer.from(JSON.stringify({ v: 1, name: "x" })));
    const head = Buffer.alloc(2);
    head.writeUInt16BE(first.length);
    raw.write(Buffer.concat([head, first]));
    raw.on("data", () => {});
    await waitFor(() => agent.sockets[1]?.destroyed);
    raw.destroy();
  } finally {
    agent.close();
  }
});

test("a side without flow control that piles up unread data drops the link", async () => {
  let serverLink;
  const agent = await agentSide(
    () => ({ v: 1, state: "ready", version: "t" }),
    (result) => {
      serverLink = result.link;
      // The Agent never reads this stream.
      serverLink.on("stream", (stream) => stream.on("error", () => {}));
    }
  );
  try {
    const { link } = await dialLink({
      host: "127.0.0.1",
      port: agent.port,
      agentKey: agent.key.raw,
      deviceKey: keyPair().privateKey,
      hello: { name: "x", flow: false }
    });
    await waitFor(() => serverLink);
    const closed = nextEvent(serverLink, "close");
    const stream = link.openStream();
    stream.on("error", () => {});
    stream.write(Buffer.alloc(MAX_STREAM_BUFFER + 70_000));
    const [error] = await closed;
    assert.match(error.message, /积压/);
    link.close();
  } finally {
    agent.close();
  }
});

test("names that could mislead the owner are refused", () => {
  const hello = (name) => Buffer.from(JSON.stringify({ v: 1, name }));
  assert.equal(parseHello(hello("  My Mac  ")).name, "My Mac");
  // Emoji joined with the zero-width joiner, and names counted by character, not UTF-16 unit.
  assert.equal(parseHello(hello("小明的 iPhone 👨‍💻")).name, "小明的 iPhone 👨‍💻");
  assert.equal(parseHello(hello("😀".repeat(64))).name.length, 128);
  for (const name of ["", "a\nb", "evil\u202egnp", "zero\u200bwidth", "x".repeat(65), "b\ufeffom"])
    assert.throws(() => parseHello(hello(name)), LinkError, JSON.stringify(name));
});

test("device records written at once keep the latest change", async () => {
  const root = await shortRoot();
  try {
    const devices = new Devices(root);
    await devices.open();
    const a = keyPair();
    const b = keyPair();
    await devices.add(a.raw, "A");
    const added = await devices.add(b.raw, "B");
    // A connection marks A seen while the owner removes B: B must stay gone.
    await Promise.all([devices.seen(keyFingerprint(a.raw)), devices.remove(added.id)]);
    const again = new Devices(root);
    await again.open();
    assert.deepEqual(
      again.list().map((device) => device.name),
      ["A"]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a device whose removal could not be written down is still there to be removed", async () => {
  const root = await shortRoot();
  const home = join(root, "home");
  try {
    await mkdir(home);
    const devices = new Devices(home);
    await devices.open();
    const { id } = await devices.add(keyPair().raw, "A");
    await rm(home, { recursive: true });
    await assert.rejects(devices.remove(id), { code: "ENOENT" });
    assert.deepEqual(
      devices.list().map((device) => device.id),
      [id]
    );
    await mkdir(home);
    assert.equal(await devices.remove(id), true);
    const again = new Devices(home);
    await again.open();
    assert.deepEqual(again.list(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a device with an unfit name hears why, and a bad key gets no answer and no error", async () => {
  const results = [];
  const agent = await agentSide(
    () => ({ v: 1, state: "ready", version: "t" }),
    (result) => results.push(result)
  );
  const errors = [];
  const logged = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await assert.rejects(
      dialLink({
        host: "127.0.0.1",
        port: agent.port,
        agentKey: agent.key.raw,
        deviceKey: keyPair().privateKey,
        hello: { name: "evil\u202egnp" }
      }),
      /设备名须为/
    );
    // 96 zero bytes: an all-zero ephemeral key, which X25519 turns into an all-zero secret.
    const raw = connect({ host: "127.0.0.1", port: agent.port });
    raw.on("error", () => {});
    const message = Buffer.alloc(98);
    message.writeUInt16BE(96);
    raw.write(message);
    await new Promise((resolve) => raw.once("close", resolve));
    await waitFor(() => results.length === 2);
    assert.deepEqual(results, [undefined, undefined]);
    assert.deepEqual(errors, []);
  } finally {
    console.error = logged;
    agent.close();
  }
});
