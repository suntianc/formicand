import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  controlAddress,
  controlEvents,
  controlProof,
  controlRequest,
  UnprovenAgentError
} from "../dist/src/kit/link/local.js";
import { AgentAlreadyRunningError, closeControl, listenControl } from "../dist/agent/control.js";
import { runningService } from "../dist/agent/commands/run.js";
import { NotAnsweringError } from "../dist/src/kit/install/service-commands.js";

/**
 * On Windows the channel is a named pipe that any user of the machine may
 * create first. A socket stands in for it here; what differs is only that its
 * address carries the service's key.
 */
async function channel(t) {
  // A short root: Unix socket paths are capped near 104 bytes, and test temp roots are long.
  const home = await mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const { key } = controlAddress(home, "win32");
  const path =
    process.platform === "win32" ? `\\\\.\\pipe\\${home.replaceAll(/\W/g, "-")}` : join(home, "pipe");
  return { path, key };
}

/** Another user's program on the pipe: it keeps whatever it is sent. */
async function impostor(t, address, answer) {
  const sent = [];
  let connections = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    sent.push(`${request.method} ${request.url} ${body}`);
    answer(request, response);
  });
  server.on("connection", () => (connections += 1));
  await new Promise((resolve) => server.listen(address.path, resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { sent, connections: () => connections };
}

const secrets = [
  ["/model", "PUT", { apiKey: "sk-owner-secret" }],
  ["/search", "PUT", { services: { tavily: { apiKey: "tv-owner-secret" } } }],
  ["/proposals/p/answer", "POST", { approve: true, secrets: ["mcp-owner-secret"] }],
  ["/brain/messages", "POST", { text: "owner-secret 是什么" }]
];

test("only the Windows channel carries a key, kept in the data home", () => {
  assert.deepEqual(controlAddress("/srv/me/.formicand-agent", "linux"), {
    path: "/srv/me/.formicand-agent/agent.sock"
  });
  const { path, key } = controlAddress("D:/me/.formicand-agent", "win32");
  assert.match(path, /^\\\\\.\\pipe\\formicand-agent-[0-9a-f]{24}$/);
  assert.equal(key, join("D:/me/.formicand-agent", "control-key"));
});

test("a program that took the channel first is sent nothing but the question it cannot answer", async (t) => {
  const answers = {
    "answers everything with 200": (_request, response) => response.end("{}"),
    "is an older service": (_request, response) => response.writeHead(404).end('{"error":"没有这个接口"}'),
    "sends the nonce back": (request, response) => response.end(request.url.split("=").at(-1)),
    "signs with a key of its own": (request, response) =>
      response.end(controlProof("theirs", request.url.split("=").at(-1)))
  };
  for (const [name, answer] of Object.entries(answers))
    await t.test(name, async (t) => {
      const address = await channel(t);
      const { sent } = await impostor(t, address, answer);
      // Before the service ever ran there is no key; afterwards its last one is there.
      for (const kept of [undefined, "ours"]) {
        if (kept) await writeFile(address.key, kept);
        for (const [path, method, body] of secrets)
          await assert.rejects(controlRequest(address, path, method, body), UnprovenAgentError);
        await assert.rejects(controlEvents(address, "/brain/events", () => {}).done, UnprovenAgentError);
      }
      assert.equal(sent.length, 10);
      for (const line of sent) assert.match(line, /^GET \/proof\?nonce=[0-9a-f]{64} $/);
      // Its answer to /status is not believed either: the process id in it would be ended by a stop.
      await assert.rejects(
        runningService({ request: (path) => controlRequest(address, path) }),
        NotAnsweringError
      );
    });
});

test("what follows the proof goes over the connection that gave it, or not at all", async (t) => {
  const address = await channel(t);
  await writeFile(address.key, "ours");
  // The service proves itself and goes; whoever takes the channel next must not get the request.
  const { sent, connections } = await impostor(t, address, (request, response) => {
    response.end(controlProof("ours", request.url.split("=").at(-1)), () => request.socket.destroy());
  });
  await assert.rejects(controlRequest(address, "/model", "PUT", { apiKey: "sk-owner-secret" }));
  assert.equal(connections(), 1);
  assert.equal(sent.length, 1);
});

test("the service proves itself, and requests and events go through", async (t) => {
  const address = await channel(t);
  const server = await listenControl(address, async (request, response) => {
    if (request.url === "/events") return void response.write('{"n":1}\n{"n":2}\n');
    let body = "";
    for await (const chunk of request) body += chunk;
    response.end(JSON.stringify({ path: request.url, body }));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const answers = await Promise.all(
    secrets.map(([path, method, body]) => controlRequest(address, path, method, body))
  );
  assert.deepEqual(
    answers,
    secrets.map(([path, , body]) => ({ path, body: JSON.stringify(body) }))
  );
  const seen = [];
  const events = controlEvents(address, "/events", ({ n }) => {
    seen.push(n);
    if (n === 2) events.close();
  });
  await events.done;
  assert.deepEqual(seen, [1, 2]);

  // A second service that finds the address taken leaves the first one's key alone.
  const key = await readFile(address.key, "utf8");
  await assert.rejects(
    listenControl(address, () => {}),
    AgentAlreadyRunningError
  );
  assert.equal(await readFile(address.key, "utf8"), key);
  await controlRequest(address, "/status");
});

test("a program that takes the channel and says nothing is given up on after some seconds", async (t) => {
  const address = await channel(t);
  await writeFile(address.key, "ours");
  // One never answers; the other begins an answer it never ends.
  const { sent } = await impostor(t, address, (request, response) => {
    if (sent.length % 2) response.write("0");
  });
  const began = Date.now();
  await Promise.all([
    ...secrets.map(([path, method, body]) =>
      assert.rejects(controlRequest(address, path, method, body), UnprovenAgentError)
    ),
    assert.rejects(controlEvents(address, "/brain/events", () => {}).done, UnprovenAgentError)
  ]);
  const took = Date.now() - began;
  // Longer than a virus scanner may keep a starting service from writing its key.
  assert.ok(took > 5_000 && took < 15_000, `${took} ms`);
  for (const line of sent) assert.match(line, /^GET \/proof/);
});

/** Windows refuses to put the key in place for that many tries, as while a virus scanner looks at it. */
function heldUp(t, times) {
  const { rename } = fs;
  const refused = { count: 0 };
  t.mock.method(fs, "rename", async (from, to) => {
    if (!String(to).endsWith("control-key") || refused.count >= times) return rename(from, to);
    refused.count += 1;
    throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return refused;
}

test("a key that Windows holds up for a moment is written after all", async (t) => {
  const address = await channel(t);
  const refused = heldUp(t, 3);
  const server = await listenControl(address, (_request, response) => response.end("{}"));
  t.after(() => closeControl(server, address));
  assert.equal(refused.count, 3);
  assert.deepEqual(await controlRequest(address, "/status"), {});
});

test("a service that cannot write its key lets go of whoever waits for its proof, and can end", async (t) => {
  const address = await channel(t);
  heldUp(t, Infinity);
  const sockets = [];
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  const starting = listenControl(address, () => {});
  const failed = assert.rejects(starting, { code: "EPERM" });
  const socket = connect(address.path);
  sockets.push(socket);
  const closed = new Promise((resolve) => socket.once("close", () => resolve("closed")));
  socket.on("error", () => {});
  socket.write(`GET /proof?nonce=${"0".repeat(64)} HTTP/1.1\r\nHost: agent\r\n\r\n`);
  await failed;
  const late = new Promise((resolve) => setTimeout(resolve, 2_000, "still open"));
  assert.equal(await Promise.race([closed, late]), "closed");
  assert.equal(existsSync(address.key), false);
  assert.deepEqual(
    (await readdir(join(address.key, ".."))).filter((name) => name.startsWith("control-key")),
    []
  );
});

test("a service that stops takes its key with it", async (t) => {
  const address = await channel(t);
  const server = await listenControl(address, (_request, response) => response.write('{"n":1}\n'));
  assert.equal(existsSync(address.key), true);
  // Someone follows its events, which would keep it from ending.
  let ended;
  await new Promise((seen) => (ended = controlEvents(address, "/events", seen).done.catch(() => {})));
  await closeControl(server, address);
  await ended;
  assert.equal(existsSync(address.key), false);
  // Whoever has read it before gets nowhere with it.
  await impostor(t, address, (_request, response) => response.end("{}"));
  await assert.rejects(controlRequest(address, "/status"), UnprovenAgentError);
});
