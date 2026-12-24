import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs, { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, access } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { changeAgentModel, MODEL_KEY, readAgentModel, readModelConnection } from "../dist/agent/model.js";
import { settingsAnswer } from "../dist/agent/settings.js";
import { openSecretStore, secretsLeftWithApp } from "../dist/agent/secrets.js";

const cli = resolve("dist/agent/cli.js");
const unix = process.platform !== "win32";

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "fas-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The CLI with a data home under root, secrets in files, and the key piped in. */
function agent(root, args, input = "") {
  const env = {
    ...process.env,
    FORMICAND_AGENT_HOME: join(root, "home"),
    FORMICAND_AGENT_SECRET_STORE: "file"
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

test("model set keeps the key in the secret store and only the connection in model.json", async () => {
  await withRoot(async (root) => {
    const home = join(root, "home");
    const set = await agent(
      root,
      [
        "model",
        "set",
        "--base-url",
        "https://models.example/v1/",
        "--model",
        "m-1",
        "--api",
        "anthropic-messages"
      ],
      "sk-first\n"
    );
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /已保存：m-1 @ https:\/\/models\.example\/v1，Key 存在本机文件/);
    const saved = JSON.parse(await readFile(join(home, "model.json"), "utf8"));
    assert.deepEqual(saved, {
      baseUrl: "https://models.example/v1",
      model: "m-1",
      api: "anthropic-messages"
    });
    assert.equal(await readFile(join(home, "secrets/model-key"), "utf8"), "sk-first");
    if (unix) {
      assert.equal((await stat(join(home, "secrets/model-key"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(home, "secrets"))).mode & 0o777, 0o700);
    }

    // Left-out settings keep their values; the key is asked for again.
    const change = await agent(root, ["model", "set", "--model", "m-2"], "sk-second\n");
    assert.equal(change.code, 0, change.stderr);
    const show = await agent(root, ["model", "show"]);
    assert.equal(show.code, 0, show.stderr);
    assert.match(
      show.stdout,
      /模型：m-2\n地址：https:\/\/models\.example\/v1\n接口格式：Anthropic Messages\nKey：已保存在本机文件/
    );
    assert.ok(!show.stdout.includes("sk-"), show.stdout);
    assert.equal(await readFile(join(home, "secrets/model-key"), "utf8"), "sk-second");

    // An empty key keeps the saved one.
    const keep = await agent(root, ["model", "set", "--model", "m-3"], "\n");
    assert.equal(keep.code, 0, keep.stderr);
    assert.equal(await readFile(join(home, "secrets/model-key"), "utf8"), "sk-second");
    assert.equal(JSON.parse(await readFile(join(home, "model.json"), "utf8")).model, "m-3");

    // But not for another server: the key would go there with the next request.
    const moved = await agent(root, ["model", "set", "--base-url", "https://other.example/v1"], "\n");
    assert.equal(moved.code, 1, moved.stdout);
    assert.match(moved.stderr, /^API 地址换到了别的服务器，请重新填写 API Key$/m);
    const path = await agent(root, ["model", "set", "--base-url", "https://models.example/v2"], "\n");
    assert.equal(path.code, 0, path.stderr);
    assert.equal(
      JSON.parse(await readFile(join(home, "model.json"), "utf8")).baseUrl,
      "https://models.example/v2"
    );
    assert.equal(await readFile(join(home, "secrets/model-key"), "utf8"), "sk-second");
  });
});

test("model set refuses bad settings and an empty key before saving anything", async () => {
  await withRoot(async (root) => {
    const home = join(root, "home");
    for (const [args, input, message] of [
      [["model", "set", "--model", "m"], "k\n", /请填写模型地址/],
      [["model", "set", "--base-url", "ftp://x", "--model", "m"], "k\n", /须以 http/],
      [["model", "set", "--base-url", "https://x", "--model", "m", "--api", "grpc"], "k\n", /接口格式/],
      [["model", "set", "--base-url", "https://x", "--model", "m"], "\n", /请填写 API Key/],
      [["model", "set", "--unknown", "x"], "", /--unknown/]
    ]) {
      const result = await agent(root, args, input);
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, message);
      assert.ok(!/\n\s+at /.test(result.stderr), result.stderr);
    }
    assert.equal(await exists(join(home, "model.json")), false);
    assert.equal(await exists(join(home, "secrets")), false);
    const show = await agent(root, ["model", "show"]);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /模型：还没有设置/);
  });
});

test("a new server that cannot be saved leaves the old one with its own key", async (t) => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const old = { baseUrl: "https://old.example/v1", model: "m-1", api: "openai-completions" };
    const next = { ...old, baseUrl: "https://new.example/v1" };
    const { rename } = fs;
    let full = true;
    t.mock.method(fs, "rename", (from, to) =>
      full && String(to).endsWith("model.json")
        ? Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
        : rename(from, to)
    );
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    // Nothing was set before: the key goes again.
    await assert.rejects(changeAgentModel(root, store, next, { key: "sk-new" }), { code: "ENOSPC" });
    assert.equal(await store.get(MODEL_KEY), undefined);
    full = false;
    await changeAgentModel(root, store, old, { key: "sk-old" });
    full = true;
    await assert.rejects(changeAgentModel(root, store, next, { key: "sk-new" }), { code: "ENOSPC" });
    assert.deepEqual(await readAgentModel(root), old);
    assert.equal(await store.get(MODEL_KEY), "sk-old");
  });
});

test("changes to the model come one after another, so that a key stays with its server", async () => {
  await withRoot(async (home) => {
    const store = await openSecretStore(home, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const slow = {
      kind: store.kind,
      get: (name) => store.get(name),
      delete: (name) => store.delete(name),
      set: async (name, value) => {
        await store.set(name, value);
        // Long enough for all of the other change to come between a key and its server.
        if (value === "sk-one") await delay(100);
      }
    };
    const put = (path, body, fromDevice) =>
      settingsAnswer({ home, store: slow }, { method: "PUT", path, body: async () => body, fromDevice });
    const model = { model: "m-1", api: "openai-completions" };
    const [old, one, two] = ["old", "one", "two"].map((name) => `https://${name}.example/v1`);
    await changeAgentModel(home, store, { ...model, baseUrl: old }, { key: "sk-old" });
    const changes = Promise.all([
      put("/model", { ...model, baseUrl: one, apiKey: "sk-one" }),
      put("/model", { ...model, baseUrl: two, apiKey: "sk-two" })
    ]);
    await waitForKey(store, "sk-one");
    // The new key is there and its server is not yet named: who reads now waits for both.
    assert.equal((await readAgentModel(home)).baseUrl, old);
    const reading = readModelConnection(home, store);
    // The thinking level needs no key, so it waits for none, and is kept.
    await put("/model/thinking", { level: "low" });
    assert.equal(await store.get(MODEL_KEY), "sk-one");
    // A device names the address that was saved when it asked, which by its turn is another's.
    await assert.rejects(put("/model", { ...model, baseUrl: `${two}/other` }, true), /同时填写 API Key/);
    const read = await reading;
    assert.ok(
      [
        [one, "sk-one"],
        [two, "sk-two"]
      ].some(([baseUrl, key]) => read.model.baseUrl === baseUrl && read.key === key),
      JSON.stringify(read)
    );
    await changes;
    const { model: saved, key } = await readModelConnection(home, store);
    assert.deepEqual([saved.baseUrl, saved.thinking, key], [two, "low", "sk-two"]);
  });
});

async function waitForKey(store, key) {
  while ((await store.get(MODEL_KEY)) !== key) await delay(1);
}

test("the file store reads nothing it was not given and refuses odd names", async () => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    assert.equal(store.kind, "file");
    assert.equal(await store.get("model-key"), undefined);
    await store.delete("model-key");
    await store.set("model-key", "值");
    assert.equal(await store.get("model-key"), "值");
    await store.delete("model-key");
    assert.equal(await store.get("model-key"), undefined);
    for (const name of ["../x", "Model", "", "a/b"]) await assert.rejects(store.get(name), /密钥名称不合法/);
    await assert.rejects(
      openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "plain" } }),
      /只能是 file/
    );
  });
});

test("secrets written at once do not take each other's file away", async () => {
  await withRoot(async (root) => {
    const store = await openSecretStore(root, { env: { FORMICAND_AGENT_SECRET_STORE: "file" } });
    const values = Array.from({ length: 20 }, (_, index) => `值 ${index}`);
    await Promise.all(values.map((value) => store.set("model-key", value)));
    assert.ok(values.includes(await store.get("model-key")));
    const left = await readdir(root, { recursive: true });
    assert.deepEqual(
      left.filter((name) => name.endsWith(".tmp")),
      []
    );
  });
});

/** A stand-in for a keychain command: one file per argument list, missing items exit with `missing`. */
async function fakeCommand(root, name, script) {
  const file = join(root, name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return file;
}

test(
  "Linux desktops use secret-tool, keyed by data home; without a session bus, files",
  { skip: !unix },
  async () => {
    await withRoot(async (root) => {
      const log = join(root, "calls");
      await fakeCommand(
        root,
        "secret-tool",
        `echo "$@" >> "${log}"
item="${root}/item"
case "$1" in
  store) cat > "$item" ;;
  lookup) [ -f "$item" ] || exit 1; cat "$item" ;;
  clear) rm -f "$item" ;;
esac`
      );
      const home = join(root, "home");
      const env = { PATH: root, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
      const store = await openSecretStore(home, { platform: "linux", env });
      assert.equal(store.kind, "secret-tool");
      assert.equal(await store.get("model-key"), undefined);
      await store.set("model-key", "sk-linux");
      assert.equal(await store.get("model-key"), "sk-linux");
      await store.delete("model-key");
      assert.equal(await store.get("model-key"), undefined);
      const calls = await readFile(log, "utf8");
      assert.ok(calls.includes(`service formicand-agent home ${home} name model-key`), calls);
      assert.ok(!calls.includes("sk-linux"), "the secret never goes on the command line");

      const container = await openSecretStore(home, { platform: "linux", env: { PATH: root } });
      assert.equal(container.kind, "file");
    });
  }
);

test("macOS keeps secrets through the native host, one account per data home", { skip: !unix }, async () => {
  await withRoot(async (root) => {
    const host = await fakeCommand(
      root,
      "host",
      `item="${root}/item-$(echo "$3" | shasum | cut -c1-8)"
echo "$@" >> "${root}/calls"
case "$2" in
  set) cat > "$item" ;;
  get) [ -f "$item" ] || { echo 没有这项密钥 >&2; exit 3; }; cat "$item" ;;
  delete) [ -f "$item" ] || { echo 没有这项密钥 >&2; exit 3; }; rm "$item" ;;
esac`
    );
    const first = await openSecretStore(join(root, "a"), { platform: "darwin", env: {}, host });
    const second = await openSecretStore(join(root, "b"), { platform: "darwin", env: {}, host });
    assert.equal(first.kind, "keychain");
    await first.set("model-key", "sk-a");
    assert.equal(await second.get("model-key"), undefined);
    assert.equal(await first.get("model-key"), "sk-a");
    await first.delete("model-key");
    await first.delete("model-key");
    assert.equal(await first.get("model-key"), undefined);
    assert.match(
      await readFile(join(root, "calls"), "utf8"),
      new RegExp(`secret set model-key@${join(root, "a")}`)
    );

    const broken = await fakeCommand(root, "broken", "echo 钥匙串已锁定 >&2; exit 1");
    const locked = await openSecretStore(join(root, "a"), { platform: "darwin", env: {}, host: broken });
    await assert.rejects(locked.get("model-key"), /钥匙串已锁定/);
  });
});

test("an install by the command tells when the secrets were left with the edition that has a window", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "fa-left-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "data");
  await mkdir(join(home, "secrets"), { recursive: true });
  const appRoot = join(root, "formicand-agent/versions/0.2.0/app");
  const asked = [];
  const keychain = (code) => async (command, args) => {
    asked.push([command, ...args]);
    if (code) throw Object.assign(new Error("security failed"), { code });
  };
  const mac = { platform: "darwin", appRoot };
  assert.equal(await secretsLeftWithApp(home, { ...mac, exec: keychain(44) }), false);
  assert.equal(await secretsLeftWithApp(home, { ...mac, exec: keychain(0) }), true);
  assert.deepEqual(asked[1].slice(1), [
    "find-generic-password",
    "-s",
    "Formicand Agent",
    "-a",
    `identity-key@${home}`
  ]);
  const windows = { platform: "win32", appRoot };
  assert.equal(await secretsLeftWithApp(home, windows), false);
  await writeFile(join(home, "secrets/identity-key.sealed"), "x");
  assert.equal(await secretsLeftWithApp(home, windows), true);
  // The edition with a window reads them itself, and once set anew nothing is left to tell.
  assert.equal(await secretsLeftWithApp(home, { ...windows, appRoot: join(root, "app") }), false);
  await writeFile(join(home, "secrets/identity-key"), "x");
  assert.equal(await secretsLeftWithApp(home, windows), false);
  assert.equal(await secretsLeftWithApp(home, { ...mac, exec: keychain(0) }), false);
});

test(
  "the built macOS host carries its own signing identifier and refuses bad usage",
  { skip: process.platform !== "darwin" },
  async () => {
    const host = resolve("dist/agent/native/formicand-agent-host");
    const { stderr } = await promisify(execFile)("/usr/bin/codesign", ["-dv", host]);
    assert.match(stderr, /Identifier=io\.github\.suntianc\.formicand\.agent/);
    const usage = await promisify(execFile)(host, ["secret"]).then(
      () => assert.fail("usage error expected"),
      (error) => error
    );
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /用法/);
  }
);
