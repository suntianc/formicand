import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { QUEEN } from "../dist/agent/product.js";
import { versionPackage } from "../dist/src/kit/install/versions.js";
import { SERVER } from "../dist/src/server-edition/product.js";
import { serverPackageName } from "../scripts/package-server.mjs";
import { SERVER_FILES } from "../scripts/stage-server.mjs";

const unix = process.platform !== "win32";

test("the server edition carries what the desktop's backend and its Agents read", () => {
  const { files } = createRequire(import.meta.url)("../electron-builder.base.cjs");
  // The window: its host, its pages, and what the archive says about itself, which stage-app.mjs writes.
  // Nothing is in licenses/ here; a desktop build may add some.
  const window = ["desktop/**/*.cjs", "web/**/*", "package.json", "licenses/**/*"];
  const listed = files
    .filter((entry) => !entry.startsWith("!") && !window.includes(entry))
    .map((entry) => (entry.startsWith("docs/") ? entry : entry.replace(/\/\*\*\/\*$/, "")));
  assert.deepEqual([...SERVER_FILES].sort(), listed.sort());
});

test("a package has the name its install command and its updates look for", () => {
  for (const product of [QUEEN, SERVER])
    for (const [platform, arch] of [
      ["linux", "x64"],
      ["linux", "arm64"],
      ["darwin", "arm64"],
      ["darwin", "x64"],
      ["win32", "x64"],
      ["win32", "arm64"]
    ])
      assert.equal(
        serverPackageName(product.id, "0.2.0", platform, arch),
        versionPackage(product, "0.2.0", platform, arch)
      );
});

const scripts = [
  { product: SERVER, file: "scripts/server-install.sh" },
  { product: QUEEN, file: "scripts/agent-install.sh" }
];

test("both install scripts are one script for two products", async () => {
  const bodies = [];
  for (const { product, file } of scripts) {
    const text = await readFile(file, "utf8");
    const value = (name) => new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1];
    assert.equal(value("product"), product.id);
    assert.equal(value("command"), product.command);
    assert.equal(value("label"), product.label);
    assert.equal(value("entry"), product.entry);
    bodies.push(text.slice(text.indexOf("# Everything runs from main")));
  }
  assert.equal(bodies[0], bodies[1]);
});

test("both PowerShell install scripts are one script for two products", async () => {
  const bodies = [];
  for (const { product, file, prefix } of [
    { product: SERVER, file: "scripts/server-install.ps1", prefix: "FORMICAND" },
    { product: QUEEN, file: "scripts/agent-install.ps1", prefix: "FORMICAND_AGENT" }
  ]) {
    const text = await readFile(file, "utf8");
    const value = (name) => new RegExp(`^  ${name} = (.*)$`, "m").exec(text)?.[1];
    assert.equal(value("Product"), `'${product.id}'`);
    assert.equal(value("Command"), `'${product.command}'`);
    assert.equal(value("Label"), `'${product.label}'`);
    assert.equal(value("Entry"), `'${product.entry.replaceAll("/", "\\")}'`);
    assert.equal(value("Installing"), `'${prefix}_INSTALLING'`);
    assert.equal(value("Version"), `$env:${prefix}_VERSION`);
    bodies.push(text.slice(text.indexOf("# Windows refuses while")));
  }
  assert.equal(bodies[0], bodies[1]);
});

/** A `curl` that serves files, a `uname` for the machine, and a package whose program tells what it was run with. */
async function machine(t, { product, system = "Linux", arch = "aarch64", target = "linux-arm64" }) {
  const root = await mkdtemp(join(tmpdir(), "fi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const served = join(root, "served");
  const stage = join(root, "stage");
  await mkdir(join(stage, "node/bin"), { recursive: true });
  await mkdir(join(stage, "app"));
  await mkdir(served);
  await mkdir(bin);
  const program = async (path, text) => {
    await writeFile(path, text);
    await chmod(path, 0o755);
  };
  await program(join(stage, "node/bin/node"), `#!/bin/sh\n[ "$1" = --version ] || echo "ran $*"\n`);
  await writeFile(join(stage, "app/package.json"), "{}");
  const name = `${product.id}-0.2.0-${target}.tar.gz`;
  execFileSync("tar", ["-czf", join(served, name), "-C", stage, "node", "app"]);
  const digest = createHash("sha256")
    .update(await readFile(join(served, name)))
    .digest("hex");
  await writeFile(join(served, `${name}.sha256`), `${digest}  ${name}\n`);
  const asset = (file) =>
    `"browser_download_url": "https://github.com/suntianc/formicand/releases/download/v0.2.0/${file}"`;
  await writeFile(
    join(served, "releases"),
    [`${product.id}-0.3.0-other-arm64.tar.gz`, name, `${product.id}-0.1.0-${target}.tar.gz`]
      .map(asset)
      .join("\n")
  );
  await program(
    join(bin, "curl"),
    `#!/bin/sh\nfor last; do :; done\nname=\${last##*/}\ncp "${served}/\${name%%\\?*}" "$5"\n`
  );
  await program(join(bin, "uname"), `#!/bin/sh\n[ "$1" = -s ] && echo ${system} || echo ${arch}\n`);
  // The sh of macOS takes the first byte of a full-width sign for part of a variable's name in this locale.
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: join(root, "home"), LANG: "en_US.UTF-8" };
  return { root, served, name, env };
}

for (const { product, file } of scripts)
  test(`${file} checks and unpacks the newest package for the machine`, { skip: !unix }, async (t) => {
    const install = (host) => spawnSync("/bin/sh", [resolve(file)], { env: host.env, encoding: "utf8" });
    const host = await machine(t, { product });
    const done = install(host);
    assert.equal(done.status, 0, done.stderr);
    const root = join(host.env.HOME, ".local/share", product.id);
    assert.match(done.stdout, new RegExp(`ran ${root}/versions/0\\.2\\.0/app/${product.entry} setup\\n$`));
    await writeFile(join(host.served, `${host.name}.sha256`), `${"0".repeat(64)}  ${host.name}\n`);
    const refused = install(host);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /SHA-256 不一致/);

    const mac = install(await machine(t, { product, system: "Darwin", arch: "arm64", target: "mac-arm64" }));
    assert.equal(mac.status, 0, mac.stderr);
    const intel = install(await machine(t, { product, system: "Darwin", arch: "x86_64" }));
    assert.match(intel.stderr, /只支持 Apple 芯片/);
    const none = install(await machine(t, { product, target: "linux-x64" }));
    assert.match(none.stderr, /还没有 linux arm64/);
  });
