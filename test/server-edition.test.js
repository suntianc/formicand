import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import { SERVER } from "../dist/src/server-edition/product.js";
import { setupCommand } from "../dist/src/server-edition/setup.js";
import { control, startQueen, waitFor } from "./fixtures/queen.mjs";

const command = resolve("dist/src/cli/server.js");
const desktopBackend = resolve("dist/src/cli/backend.js");
const unix = process.platform !== "win32";

/** A data home for each side, with no Tailscale, model catalog or model to reach. */
async function machine(t) {
  // Short, as a Unix socket's path may only be about a hundred bytes long.
  const root = await mkdtemp("/tmp/fs-");
  await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
  await chmod(join(root, "tailscale"), 0o755);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:FORMICAND_|PI_)/.test(name))
  );
  const env = {
    ...inherited,
    PATH: `${root}:/usr/bin:/bin`,
    FORMICAND_HOME: join(root, "formicand"),
    FORMICAND_MODEL_CATALOG_URL: "",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_AGENT_HOME: join(root, "queen"),
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: String(await availableLocalHttpPort())
  };
  const running = [];
  t.after(async () => {
    await Promise.all(running.map((one) => one.stop()));
    await rm(root, { recursive: true, force: true });
  });
  const keep = (one) => {
    running.push(one);
    return one;
  };
  return {
    env,
    home: env.FORMICAND_HOME,
    queenHome: env.FORMICAND_AGENT_HOME,
    async queen() {
      const queen = await startQueen(env);
      let stopped;
      return keep({ stop: () => (stopped ??= queen.stop()) });
    },
    serve: async (entry = command) => keep(await startBackend(env, entry)),
    /** Run `formicand` to its end; a pipe is not a terminal, so it asks nothing. */
    formicand: (...args) => run(env, args)
  };
}

const run = (env, args) =>
  new Promise((done) => {
    execFile(process.execPath, [command, ...args], { env }, (error, stdout, stderr) =>
      done({ code: error ? error.code : 0, stdout, stderr })
    ).stdin.end();
  });

function startBackend(env, entry) {
  const child = spawn(process.execPath, [entry, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((done) => child.once("exit", done));
  return new Promise((done, fail) => {
    let output = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("listening on"))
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

const instance = async (home) =>
  JSON.parse(await readFile(join(home, "runtime/backend-instance.json"), "utf8"));

/** What the owner does at Queen: a code, then yes once the device asks. */
async function offer(queenHome) {
  const { code } = await control(queenHome, "/pairing", "POST", {});
  return {
    code,
    asking: () => waitFor(async () => (await control(queenHome, "/devices")).request, "a pairing request"),
    async allow() {
      const request = await this.asking();
      await control(queenHome, "/pairing/answer", "POST", { id: request.id, allow: true });
      return request;
    }
  };
}

test(
  "a server is paired from its terminal, stays connected across restarts and leaves on unpair",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    await host.queen();
    let backend = await host.serve();
    assert.match(
      (await host.formicand("status")).stdout,
      /正在运行[\s\S]*还没有配对[\s\S]*这台机器上就有 Queen/
    );

    const code = await offer(host.queenHome);
    const [paired, request] = await Promise.all([host.formicand("pair", code.code), code.allow()]);
    assert.equal(paired.code, 0, paired.stderr);
    assert.equal(request.kind, "server");
    // Both fingerprints are there to compare with what Queen shows.
    assert.ok(paired.stdout.includes(request.fingerprint), paired.stdout);
    assert.match(paired.stdout, /已接入 Queen/);

    const online = () =>
      waitFor(async () => {
        const { nodes } = await control(host.queenHome, "/nodes");
        return nodes.length === 1 && nodes[0].online && nodes[0].projects && nodes[0];
      }, "the server online with its projects");
    const { version } = JSON.parse(await readFile("package.json", "utf8"));
    assert.equal((await online()).version, version);
    assert.equal((await control(host.queenHome, "/devices")).devices[0].kind, "server");
    assert.match((await host.formicand("status")).stdout, /Queen \S+：已连接/);

    const record = join(host.home, "personal-agent.json");
    assert.equal((await stat(record)).mode & 0o777, 0o600);

    await backend.stop();
    assert.match((await host.formicand("status")).stderr, /没有运行/);
    backend = await host.serve();
    await online();

    assert.match((await host.formicand("unpair")).stdout, /已取消和 Queen 的配对。\n$/);
    assert.deepEqual((await control(host.queenHome, "/devices")).devices, []);
    assert.match((await host.formicand("unpair")).stdout, /还没有/);
  }
);

test(
  "only this machine's owner manages the pairing, and leaving a pairing cancels it",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    await host.queen();
    await host.serve();
    const { url, token } = await instance(host.home);
    const ask = (path, credential, init = {}) =>
      fetch(url + path, {
        ...init,
        headers: { "x-formicand-token": credential, "content-type": "application/json" }
      });
    const session = await (
      await ask("/api/session", token, {
        method: "POST",
        body: JSON.stringify({ clientName: "t", protocolVersion: "1.0" })
      })
    ).json();
    const run = (await readFile(join(host.home, "runtime/run-credential"), "utf8")).trim();
    for (const credential of [session.session.token, run]) {
      assert.equal((await ask("/api/queen-link", credential)).status, 403);
      assert.equal((await ask("/api/queen-link", credential, { method: "DELETE" })).status, 403);
      assert.equal(
        (await ask("/api/queen-link/pair", credential, { method: "POST", body: "{}" })).status,
        403
      );
    }

    const code = await offer(host.queenHome);
    const leaving = new AbortController();
    const waiting = ask("/api/queen-link/pair", token, {
      method: "POST",
      body: JSON.stringify({ code: code.code }),
      signal: leaving.signal
    });
    await code.asking();
    await waiting;
    // A second one meanwhile is turned away, and the first is still being asked about.
    const second = await (await ask("/api/queen-link/pair", token, { method: "POST", body: "{}" })).text();
    assert.match(second, /"state":"failed".*正在配对/);
    assert.ok((await control(host.queenHome, "/devices")).request);
    leaving.abort();
    await waitFor(async () => !(await control(host.queenHome, "/devices")).request, "the request to go");
    assert.deepEqual((await control(host.queenHome, "/devices")).devices, []);

    // The Queen on this machine takes it without a code, and still as a server.
    const joined = await (await ask("/api/queen-link/pair", token, { method: "POST", body: "{}" })).text();
    assert.equal(JSON.parse(joined).state, "paired");
    assert.equal((await control(host.queenHome, "/devices")).devices[0].kind, "server");

    const wrong = await host.formicand("pair", "nonsense");
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /不是 .*的配对码/);
    // A code that did not work leaves the pairing there was.
    assert.match((await host.formicand("status")).stdout, /已连接/);
  }
);

test(
  "a server says why it cannot reach Queen, and pairs anew when its key is of no use",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    const queen = await host.queen();
    const backend = await host.serve();
    const { url, token } = await instance(host.home);
    await (
      await fetch(`${url}/api/queen-link/pair`, {
        method: "POST",
        headers: { "x-formicand-token": token, "content-type": "application/json" },
        body: "{}"
      })
    ).text();
    await queen.stop();
    const cut = await waitFor(async () => {
      const { stdout } = await host.formicand("status");
      return /原因：/.test(stdout) && stdout;
    }, "a reason");
    assert.match(cut, /没有连上[\s\S]*会自动重连/);

    // The desktop app seals the key in the system's store, which this edition cannot open.
    await backend.stop();
    const record = join(host.home, "personal-agent.json");
    const kept = JSON.parse(await readFile(record, "utf8"));
    kept.device.ciphertext = Buffer.from("sealed elsewhere").toString("base64");
    await writeFile(record, JSON.stringify(kept));
    await host.queen();
    await host.serve();
    assert.match((await host.formicand("status")).stdout, /用不了了[\s\S]*formicand pair/);
    // A code that comes to nothing leaves that record for the desktop app, which can still use it.
    assert.equal((await host.formicand("pair", "nonsense")).code, 1);
    assert.deepEqual(JSON.parse(await readFile(record, "utf8")), kept);
    assert.match((await host.formicand("status")).stdout, /用不了了/);
    const code = await offer(host.queenHome);
    const [paired] = await Promise.all([host.formicand("pair", code.code), code.allow()]);
    assert.equal(paired.code, 0, paired.stderr);
    assert.match((await host.formicand("status")).stdout, /已连接/);
    const aside = async () =>
      (await readdir(host.home)).filter((name) => name.startsWith("personal-agent.json.reset-")).length;
    assert.equal(await aside(), 1);

    // A damaged record tells Queen nothing, but it can be let go of.
    await writeFile(record, "{");
    const left = await host.formicand("unpair");
    assert.equal(left.code, 0, left.stderr);
    assert.match(left.stdout, /没法告诉她[\s\S]*queen devices/);
    assert.match((await host.formicand("status")).stdout, /还没有配对/);
    assert.equal(await aside(), 2);
  }
);

test(
  "a Queen here from before servers is not joined, and one that does not answer is no obstacle",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    await mkdir(host.queenHome);
    const asked = [];
    let answers = true;
    const old = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      if (answers)
        response.end(JSON.stringify({ app: "formicand-agent", version: "0.1.0", features: ["local-join"] }));
    });
    await new Promise((done) => old.listen(join(host.queenHome, "agent.sock"), done));
    t.after(() => {
      old.close();
      old.closeAllConnections();
    });
    await host.serve();
    const { url, token } = await instance(host.home);
    const joined = await fetch(`${url}/api/queen-link/pair`, {
      method: "POST",
      headers: { "x-formicand-token": token, "content-type": "application/json" },
      body: "{}"
    });
    assert.match(await joined.text(), /"failed".*版本太旧/);
    // She would have kept it as a computer that may work in all the others.
    assert.ok(!asked.includes("POST /devices"), asked.join());

    answers = false;
    const status = await host.formicand("status");
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /还没有配对/);
    assert.match((await host.formicand("pair", "nonsense")).stderr, /不是 .*的配对码/);
  }
);

test("an Agent working here cannot use the owner's command", async (t) => {
  const host = await machine(t);
  for (const args of [["unpair"], ["pair", "x"], ["serve"]]) {
    const refused = await run({ ...host.env, FORMICAND_RUN_ID: "run-1" }, args);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /给主人用的命令/);
  }
});

test("one data home has one backend, and the desktop's keeps its own link", { skip: !unix }, async (t) => {
  const host = await machine(t);
  const missing = await host.formicand("status");
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /没有运行/);
  await host.serve(desktopBackend);
  for (const args of [["status"], ["pair", "x"], ["unpair"], ["update"]])
    assert.match((await host.formicand(...args)).stderr, /桌面版 Formicand/);
  const second = await host.formicand("serve");
  assert.equal(second.code, 1);
  assert.match(second.stderr, /已经有一个后台在运行/);
  for (const args of [["nonsense"], ["update", "nonsense"], ["logs", "-x"], ["status", "x"]])
    assert.equal((await host.formicand(...args)).code, 2, args.join(" "));
});

test(
  "a record left by a machine that lost power does not keep the backend from starting",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    const backend = await host.serve();
    const record = await instance(host.home);
    await backend.stop();
    // Its number now belongs to a process that does not answer as the backend.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    t.after(() => other.kill());
    const left = (startedAt) =>
      writeFile(
        join(host.home, "runtime/backend-instance.json"),
        JSON.stringify({ ...record, pid: other.pid, startedAt })
      );
    await left(new Date().toISOString());
    assert.match((await host.formicand("status")).stderr, /无法确认/);
    await left(new Date(Date.now() - 60_000).toISOString());
    assert.match((await host.formicand("status")).stderr, /没有运行/);
    await host.serve();
    assert.match((await host.formicand("status")).stdout, /正在运行/);
    assert.equal(other.exitCode ?? other.signalCode, null);
  }
);

test(
  "the backend of a desktop app that was deleted makes way for the install",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    const home = join(host.home, "..");
    const appRoot = join(home, ".local/share/formicand-server/versions/0.2.0/app");
    await mkdir(appRoot, { recursive: true });
    await writeFile(join(appRoot, "package.json"), JSON.stringify({ version: "0.2.0" }));
    const said = [];
    const setup = () =>
      setupCommand(
        { home: host.home, version: "0.2.0", interactive: false, print: (text) => said.push(text) },
        {
          product: SERVER,
          platform: "linux",
          env: host.env,
          home,
          appRoot,
          exec: async () => {
            throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
          }
        }
      );
    await host.serve(desktopBackend);
    await assert.rejects(setup(), /正在运行桌面版 Formicand（进程 \d+）/);
    const file = join(host.home, "runtime/backend-instance.json");
    const record = { ...(await instance(host.home)), codeRoot: join(home, "Trash/Formicand.app") };
    await writeFile(file, JSON.stringify(record));
    // What it has under way comes first; a clone would have to start over.
    await writeFile(join(home, "git"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const ask = (path, body) =>
      fetch(`${record.url}/api/project-clones${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-formicand-token": record.token },
        body: JSON.stringify(body)
      }).then((response) => response.json());
    const { clone } = await ask("", {
      remoteUrl: "https://example.test/slow.git",
      destination: join(home, "slow")
    });
    await assert.rejects(setup(), /还有任务在后台进行/);
    await ask(`/${clone.cloneId}/cancel`, {});
    await setup();
    assert.match(said[0], /已停下删掉的桌面版/);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  }
);

test(
  "a copy not installed by the command is run by hand and says where new versions are",
  { skip: !unix },
  async (t) => {
    const host = await machine(t);
    host.env.FORMICAND_RELEASES_URL = "";
    assert.match((await host.formicand("start")).stderr, /formicand serve/);
    assert.match((await host.formicand("uninstall")).stderr, /不是用安装命令装的/);
    assert.match((await host.formicand("setup")).stderr, /安装脚本解开的版本/);
    const { version } = JSON.parse(await readFile("package.json", "utf8"));
    assert.equal((await host.formicand("self-check")).stdout, `${version}\n`);

    await host.serve();
    const off = await host.formicand("update", "auto", "off");
    assert.match(off.stdout, /不能自己更新[\s\S]*自动更新：关/);
    assert.deepEqual(JSON.parse(await readFile(join(host.home, "server/update.json"), "utf8")), {
      auto: false
    });
    assert.match((await host.formicand("update", "check")).stderr, /关掉了检查更新/);

    // Putting a version in place restarts the backend, so it is the owner's here alone.
    const { url } = await instance(host.home);
    const run = (await readFile(join(host.home, "runtime/run-credential"), "utf8")).trim();
    const asked = await fetch(`${url}/api/self-update/install`, {
      method: "POST",
      headers: { "x-formicand-token": run }
    });
    assert.equal(asked.status, 403);

    assert.match((await host.formicand("stop")).stdout, /已停止/);
    assert.match((await host.formicand("status")).stderr, /没有运行/);
  }
);
