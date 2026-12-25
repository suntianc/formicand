import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Devices } from "../../dist/agent/devices.js";
import { LinkServer } from "../../dist/agent/link-server.js";
import { PairingCodes } from "../../dist/agent/pairing.js";
import { AgentClient } from "../../dist/src/kit/link/client.js";
import { rawPublicKey } from "../../dist/src/kit/link/noise.js";

const cli = resolve("dist/agent/cli.js");

export async function waitFor(check, what, most = 400) {
  for (let tries = 0; tries < most; tries += 1) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`timed out: ${what}`);
}

export function keyPair() {
  const { privateKey } = generateKeyPairSync("x25519");
  return { privateKey, raw: rawPublicKey(privateKey) };
}

/** The real service, in its own process. */
export function startQueen(env) {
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

/** One JSON answer from Queen's local channel, as her commands and the brain's tools get it. */
export function control(home, path, method = "GET", body) {
  return new Promise((done, fail) => {
    const headers = body ? { "content-type": "application/json" } : {};
    const outgoing = request({ socketPath: join(home, "agent.sock"), path, method, headers }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      response.on("end", () => done(JSON.parse(text)));
    });
    outgoing.once("error", fail);
    outgoing.end(body && JSON.stringify(body));
  });
}

/** Queen's side of the links in this process, with devices already paired. */
export async function queenSide(t) {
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
    // Earlier disconnects may already have queued last-seen updates.
    await devices.writing;
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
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
