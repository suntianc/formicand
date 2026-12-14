import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createMcpService } from "../dist/src/dashboard/mcp-service.js";
import { readMcpServers } from "../dist/src/runtime/mcp-config.js";
import { enabledMcpServers, parseMcpImport } from "../dist/src/kit/mcp/mcp-config.js";

const echo = { command: process.execPath, args: [resolve("test/fixtures/mcp-echo-server.mjs")] };

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-mcp-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const piAgentDir = join(root, "pi");
  await mkdir(home, { recursive: true });
  return {
    root,
    home,
    piAgentDir,
    service: createMcpService({ home, userHome: home, piAgentDir, harnessRoot: resolve(".") })
  };
}

test("entries are validated the way Pi reads them", async () => {
  assert.deepEqual(
    parseMcpImport(JSON.stringify({ mcpServers: { a: { command: "npx", args: ["x"] } } })).map(
      (entry) => entry.name
    ),
    ["a"]
  );
  assert.equal(
    parseMcpImport(JSON.stringify({ servers: { b: { type: "http", url: "https://x.dev/mcp" } } }))[0].name,
    "b"
  );
  assert.throws(() => parseMcpImport("{"), /不是有效的 JSON/);
  assert.throws(
    () => parseMcpImport(JSON.stringify({ c: { type: "sse", url: "https://x.dev/sse" } })),
    /不支持 SSE/
  );
  assert.throws(() => parseMcpImport(JSON.stringify({ d: { command: "x", url: "https://x.dev" } })), /之一/);
  assert.throws(() => parseMcpImport(JSON.stringify({ "e f": { command: "x" } })), /名称只能/);
  assert.throws(
    () => parseMcpImport(JSON.stringify({ g: { command: "x", exposure: "codemode" } })),
    /可见方式/
  );
  assert.throws(() => parseMcpImport(JSON.stringify({ h: { url: "ftp://x" } })), /http/);
});

test("a delayed removal cannot delete a different MCP configuration under the same name", async (t) => {
  const { service } = await setup(t);
  await service.save("echoes", echo);
  const { revision } = (await service.list()).servers[0];
  await service.save("echoes", { ...echo, args: ["other"] }, "echoes");
  await assert.rejects(service.remove("echoes", revision), /服务已变化/);
  const [current] = (await service.list()).servers;
  assert.notEqual(current.revision, revision);
  await service.remove("echoes", current.revision);
  assert.equal((await service.list()).servers.length, 0);
});

test("a server is saved, checked through Pi, renamed, switched off and removed", async (t) => {
  const { home, piAgentDir, service } = await setup(t);
  const draft = await service.test("echoes", echo);
  assert.equal(draft.state, "connected", draft.error);
  assert.deepEqual(draft.tools, ["echo", "erase"]);

  await service.save("echoes", { ...echo, description: "Echo" });
  let list = await service.list();
  assert.equal(list.servers[0].status.state, "unchecked");
  list = await service.check();
  assert.equal(list.servers[0].status.state, "connected");
  assert.deepEqual(list.servers[0].status.tools, ["echo", "erase"]);
  assert.equal(list.servers[0].exposure, "deferred");
  assert.equal(list.servers[0].oauth, false);

  // The file is the user's only; Pi's own stays empty and the probe folder is cleaned.
  assert.equal((await readFile(join(home, "mcp.json"), "utf8")).includes("echoes"), true);
  assert.equal(existsSync(join(piAgentDir, "mcp.json")), false);
  assert.deepEqual(await readdir(join(home, "runtime", "mcp-probe")), []);
  const trust = JSON.parse(await readFile(join(piAgentDir, "trust.json"), "utf8"));
  assert.deepEqual(trust, { [await realpath(join(home, "runtime", "mcp-probe"))]: true });

  await assert.rejects(service.save("echoes", echo), /已存在同名服务：echoes/);
  await assert.rejects(service.save("echoes", { command: "" }), /命令不能为空/);
  await service.save("echo_box", echo, "echoes");
  await assert.rejects(service.save("echo-box", echo), /已存在同名服务：echo_box/);
  list = await service.list();
  assert.deepEqual(
    list.servers.map((server) => server.name),
    ["echo_box"]
  );

  const connected = (await service.check()).servers[0].status;
  list = await service.setExposure("echo_box", { exposure: "direct", tools: { erase: "hidden" } });
  assert.deepEqual(list.servers[0].status, connected);
  assert.deepEqual((await service.check()).servers[0].status.tools, ["echo", "erase"]);
  let stored = (await readMcpServers(home))[0].config;
  assert.equal(stored.exposure, "direct");
  assert.deepEqual(stored.toolExposure, { erase: "hidden" });
  await service.setExposure("echo_box", { exposure: "deferred", tools: { erase: null } });
  stored = (await readMcpServers(home))[0].config;
  assert.equal(stored.exposure, undefined);
  assert.equal(stored.toolExposure, undefined);

  await service.setEnabled("echo_box", false);
  assert.deepEqual(enabledMcpServers(await readMcpServers(home)), []);
  assert.equal((await service.list()).servers[0].status.state, "disabled");
  await service.setEnabled("echo_box", true);
  assert.equal((await readMcpServers(home))[0].config.enabled, undefined);

  await assert.rejects(service.login("echo_box"), /不使用 OAuth/);
  await service.remove("echo_box");
  assert.deepEqual((await service.list()).servers, []);
  await assert.rejects(service.remove("echo_box"), /没有名为 echo_box/);
});

test("import adds several servers, refuses clashes unless replacing, and failures are reported", async (t) => {
  const { home, service } = await setup(t);
  const text = JSON.stringify({
    mcpServers: {
      echoes: echo,
      broken: { command: join(home, "missing-binary") },
      remote: { url: "https://mcp.example.invalid/mcp" }
    }
  });
  const result = await service.importJson(text, false);
  assert.deepEqual(result.imported, ["echoes", "broken", "remote"]);
  await assert.rejects(service.importJson(JSON.stringify({ echoes: echo }), false), /已存在同名服务/);
  await service.importJson(JSON.stringify({ echoes: { ...echo, description: "again" } }), true);
  assert.equal(
    (await readMcpServers(home)).find((record) => record.name === "echoes").config.description,
    "again"
  );

  const list = await service.check(["echoes", "broken"]);
  const byName = Object.fromEntries(list.servers.map((server) => [server.name, server]));
  assert.equal(byName.echoes.status.state, "connected");
  assert.equal(byName.broken.status.state, "failed");
  assert.match(byName.broken.status.error, /missing-binary/);
  assert.equal(byName.remote.status.state, "unchecked");
  assert.equal(byName.remote.oauth, true);

  // A hand-edited invalid entry is listed with its reason and can still be removed.
  await writeFile(
    join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { bad: { type: "sse", url: "https://x" } } })
  );
  const invalid = (await service.list()).servers[0];
  assert.equal(invalid.status.state, "invalid");
  assert.match(invalid.status.error, /SSE/);
  await service.save("echoes", echo);
  assert.equal(
    (await service.list()).servers.find((server) => server.name === "bad").status.state,
    "invalid"
  );
  await service.remove("bad");
  assert.deepEqual(
    (await service.list()).servers.map((server) => server.name),
    ["echoes"]
  );
});

/** A stand-in for `pi mcp list` that fails every server with an error quoting its environment. */
async function leakyPi(root) {
  const entry = join(root, "leaky-pi.mjs");
  await writeFile(
    entry,
    `import { readFileSync } from "node:fs";
const { mcpServers } = JSON.parse(readFileSync(".pi/mcp.json", "utf8"));
const servers = Object.entries(mcpServers).map(([name, config]) => {
  const token = config.env?.TOKEN ?? "";
  return { name, state: "failed", error: \`rejected \${token}, \${encodeURIComponent(token)}, \${Buffer.from(token).toString("base64")}\` };
});
process.stdout.write(JSON.stringify({ servers }));
`
  );
  return entry;
}

test("a confirmed server that fails its test is reported with its secrets hidden, and saving it again is not a clash", async (t) => {
  const { root, home, piAgentDir } = await setup(t);
  const service = createMcpService({
    home,
    userHome: home,
    piAgentDir,
    harnessRoot: resolve("."),
    piEntry: await leakyPi(root)
  });
  const secret = "s3cret/value+";
  const config = { command: "gh-mcp", env: { TOKEN: secret } };
  const { outcome, written } = await service.addTested("gh", config, "save_disabled", { TOKEN: secret });
  assert.equal(written, true);
  assert.equal(outcome.saved, true);
  assert.equal(outcome.enabled, false);
  assert.equal(outcome.error, "rejected ***, ***, ***");
  assert.equal((await readMcpServers(home))[0].config.enabled, false);
  // An attempt whose answer was not recorded saved it already; trying again reports that entry.
  const again = await service.addTested("gh", config, "save_disabled", { TOKEN: secret });
  assert.deepEqual(
    [again.outcome.saved, again.outcome.existing, again.outcome.enabled, again.written],
    [true, true, false, false]
  );
  await assert.rejects(service.addTested("gh", { command: "other" }, "save_disabled", {}), /已存在同名服务/);
  const discarded = await service.addTested("gl", config, "discard", { TOKEN: secret });
  assert.deepEqual(
    [discarded.outcome.saved, discarded.written, (await readMcpServers(home)).length],
    [false, false, 1]
  );
});
