import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { QUEEN } from "../dist/agent/product.js";
import { controlService, NotAnsweringError } from "../dist/src/kit/install/service-commands.js";
import {
  installOf,
  rollBack,
  setupInstall,
  toInstall,
  uninstall,
  writeAppCommand
} from "../dist/src/kit/install/setup.js";
import { endProgramsIn } from "../dist/src/kit/install/supervisor.js";
import { runCommand, searchPath, useInstalledHome } from "../dist/src/kit/install/versions.js";
import { recoverScript, rollbackUnit, serviceUnit, systemd } from "../dist/src/kit/install/systemd.js";
import {
  compareVersions,
  detectInstallation,
  newestRelease,
  updatePackage,
  Updater,
  UPDATE_EXIT_CODE
} from "../dist/src/kit/install/updater.js";

const repository = { owner: "fixture-owner", repo: "formicand" };
const download = (tag, name) => `https://github.com/fixture-owner/formicand/releases/download/${tag}/${name}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const linuxPackageName = (version) => updatePackage("versions", QUEEN, version, "linux", "x64");

const unix = process.platform !== "win32";
const queen = { product: QUEEN, env: {}, home: "/srv/owner", platform: "linux" };
const installed = (root) => ({ root, product: QUEEN });

/** A release as GitHub lists it, with this platform's package and checksum unless told otherwise. */
function release(version, { name = linuxPackageName(version), draft = false, assets } = {}) {
  const tag = `v${version}`;
  return {
    draft,
    tag_name: tag,
    html_url: `https://github.com/fixture-owner/formicand/releases/tag/${tag}`,
    assets: assets ?? [
      { name, browser_download_url: download(tag, name) },
      { name: `${name}.sha256`, browser_download_url: download(tag, `${name}.sha256`) }
    ]
  };
}

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "fa-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("versions order as release tags do, and each platform's package has one name", () => {
  assert.equal(compareVersions("0.2.0", "0.1.9"), 1);
  assert.equal(compareVersions("0.2.0-beta.2", "0.2.0-beta.10"), -1);
  assert.equal(compareVersions("0.2.0-beta.2", "0.2.0"), -1);
  assert.equal(compareVersions("0.2.0", "0.2.0"), 0);
  assert.equal(compareVersions("0.2.0-beta", "0.2.0-beta.1"), -1);
  assert.equal(compareVersions("next", "0.2.0"), null);
  const named = (kind, platform, arch) => updatePackage(kind, QUEEN, "1.0.0", platform, arch);
  assert.equal(named("mac", "darwin", "arm64"), "formicand-agent-1.0.0-mac-arm64.zip");
  assert.equal(named("mac", "darwin", "x64"), undefined);
  assert.equal(named("windows", "win32", "x64"), "formicand-agent-1.0.0-win-x64-setup.exe");
  // What the install command unpacks, which is another package than the App's.
  assert.equal(named("versions", "linux", "arm64"), "formicand-agent-1.0.0-linux-arm64.tar.gz");
  assert.equal(named("versions", "darwin", "arm64"), "formicand-agent-1.0.0-mac-arm64.tar.gz");
  assert.equal(named("versions", "darwin", "x64"), undefined);
});

test("the newest release above this one with this platform's package wins, from its own downloads only", () => {
  const options = {
    current: "0.1.0",
    repository,
    packageName: (version) => linuxPackageName(version)
  };
  const elsewhere = release("0.4.0", {
    assets: [
      { name: "formicand-agent-0.4.0-linux-x64.tar.gz", browser_download_url: "https://example.invalid/x" },
      {
        name: "formicand-agent-0.4.0-linux-x64.tar.gz.sha256",
        browser_download_url: "https://example.invalid/x.sha256"
      }
    ]
  });
  const found = newestRelease(
    [release("0.5.0", { draft: true }), elsewhere, release("0.3.0"), release("0.2.0"), release("0.0.9")],
    options
  );
  assert.equal(found.version, "0.3.0");
  assert.equal(found.package.url, download("v0.3.0", "formicand-agent-0.3.0-linux-x64.tar.gz"));
  // Without any package, the newest release is still reported, for the release page.
  const bare = newestRelease([release("0.2.0", { assets: [] })], options);
  assert.deepEqual(bare, {
    version: "0.2.0",
    page: "https://github.com/fixture-owner/formicand/releases/tag/v0.2.0"
  });
  assert.equal(newestRelease([release("0.1.0")], options), undefined);
  assert.throws(() => newestRelease({ message: "rate limited" }, options), /无法识别/);
});

/** <root>/versions/<version>/app as the install script leaves it, with `current` pointing at it. */
async function linuxInstall(root, version) {
  await mkdir(join(root, "versions", version, "app"), { recursive: true });
  await writeFile(join(root, "versions", version, "app/package.json"), JSON.stringify({ version }));
  execFileSync("ln", ["-sfn", join("versions", version), join(root, "current")]);
  return join(root, "versions", version, "app");
}

test("only a copy its supervisor brings back replaces itself", async (t) => {
  const root = await temporary(t);
  const appRoot = await linuxInstall(root, "0.1.0");
  const at = { product: QUEEN, env: {}, home: "/srv/owner" };
  const cgroup = async () =>
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/formicand-agent.service\n";
  const found = await detectInstallation({ ...at, appRoot, platform: "linux", cgroup });
  assert.equal(found.kind, "versions");
  assert.deepEqual(found.paths, {
    product: QUEEN,
    platform: "linux",
    root,
    command: "/srv/owner/.local/bin/queen",
    oldCommand: "/srv/owner/.local/bin/formicand-agent"
  });
  const linux = async (options) => (await detectInstallation({ ...at, platform: "linux", ...options })).kind;
  assert.equal(await linux({ appRoot, cgroup: async () => "0::/user.slice/session-1.scope\n" }), "manual");
  assert.equal(await linux({ appRoot: root, cgroup }), "manual");
  assert.match(
    (await detectInstallation({ ...at, appRoot: "/srv/owner/formicand", platform: "darwin" })).reason,
    /不是用安装命令/
  );
  const windows = join(root, "win");
  await mkdir(join(windows, "node"), { recursive: true });
  await mkdir(join(windows, "app"));
  await writeFile(join(windows, "node", "node.exe"), "");
  assert.equal(
    (await detectInstallation({ ...at, appRoot: join(windows, "app"), platform: "win32" })).kind,
    "manual"
  );
  await writeFile(join(windows, "Uninstall Formicand Agent.exe"), "");
  assert.deepEqual(await detectInstallation({ ...at, appRoot: join(windows, "app"), platform: "win32" }), {
    kind: "windows",
    root: windows
  });
});

/** A GitHub that serves one release list and the files named in it. */
function fakeGithub(releases, files) {
  const requests = [];
  const fetch = async (url) => {
    requests.push(url);
    if (url.startsWith("https://api.github.com/")) return Response.json(releases);
    const body = files[url];
    return body === undefined ? new Response("missing", { status: 404 }) : new Response(body);
  };
  return { fetch, requests };
}

/** The Linux archive of a version: node/ and app/ at the top. */
async function linuxPackage(work, version) {
  const source = join(work, `package-${version}`);
  await mkdir(join(source, "app"), { recursive: true });
  await mkdir(join(source, "node/bin"), { recursive: true });
  await writeFile(join(source, "app/package.json"), JSON.stringify({ version }));
  // The new version's self-check answers with its version.
  await writeFile(join(source, "node/bin/node"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  const archive = join(work, `${version}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", source, "node", "app"]);
  return readFile(archive);
}

/** Runs tar and the self-check for real; systemctl calls are only recorded. */
function linuxExec(systemctl = []) {
  return async (command, args) => {
    if (command !== "systemctl") return promisify(execFile)(command, args);
    systemctl.push(args.join(" "));
    return { stdout: "", stderr: "" };
  };
}

/** A Linux installation whose command and units live in a user folder beside the install. */
const linuxInstallation = (root, systemctl) => ({
  kind: "versions",
  ...installOf(
    { product: QUEEN, env: {}, home: join(root, "../user"), platform: "linux", exec: linuxExec(systemctl) },
    join(root, "versions/0/app")
  )
});

function linuxUpdater(t, { home, root, github, idle = () => true, version = "0.1.0", systemctl }) {
  const restarts = [];
  const updater = new Updater({
    product: QUEEN,
    home,
    version,
    repository,
    installation: linuxInstallation(root, systemctl),
    platform: "linux",
    arch: "x64",
    fetch: github.fetch,
    exec: linuxExec(),
    idle,
    restart: (code) => restarts.push(code)
  });
  t.after(() => updater.close());
  return { updater, restarts };
}

async function until(condition) {
  for (let tries = 0; tries < 200 && !condition(); tries += 1)
    await new Promise((done) => setTimeout(done, 25));
  assert.ok(condition(), "timed out");
}

test("a Linux install unpacks the checked package beside itself, points current at it and restarts", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  const home = join(work, "home");
  await linuxInstall(root, "0.0.9");
  await linuxInstall(root, "0.1.0");
  const bytes = await linuxPackage(work, "0.2.0");
  const name = "formicand-agent-0.2.0-linux-x64.tar.gz";
  const github = fakeGithub([release("0.2.0")], {
    [download("v0.2.0", name)]: bytes,
    [download("v0.2.0", `${name}.sha256`)]: `${sha256(bytes)}  ${name}\n`
  });
  const { updater, restarts } = linuxUpdater(t, { home, root, github });
  const answered = await updater.install();
  assert.equal(answered.state, "installing");
  assert.equal(answered.latest.version, "0.2.0");
  await until(() => restarts.length === 1);
  assert.deepEqual(restarts, [0]);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.2.0"));
  assert.equal(JSON.parse(await readFile(join(root, "current/app/package.json"), "utf8")).version, "0.2.0");
  // The new version and the one it replaced stay; older ones and the download go.
  assert.deepEqual((await readdir(join(root, "versions"))).sort(), ["0.1.0", "0.2.0"]);
  // What is left is the record the new version reads at its start.
  assert.deepEqual(await readdir(join(home, "updates")), ["attempt"]);
});

test("a package that differs from its published SHA-256 is refused and nothing changes", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  await linuxInstall(root, "0.1.0");
  const name = "formicand-agent-0.2.0-linux-x64.tar.gz";
  const github = fakeGithub([release("0.2.0")], {
    [download("v0.2.0", name)]: await linuxPackage(work, "0.2.0"),
    [download("v0.2.0", `${name}.sha256`)]: `${"0".repeat(64)}  ${name}\n`
  });
  const { updater, restarts } = linuxUpdater(t, { home: join(work, "home"), root, github });
  await assert.rejects(updater.install(), /SHA-256 不一致/);
  assert.equal(updater.status().state, "failed");
  assert.match(updater.status().error, /SHA-256 不一致/);
  assert.deepEqual(restarts, []);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));
  assert.deepEqual(await readdir(join(work, "home", "updates")), []);
});

test("an automatic update downloads at once but waits for the brain to be idle; the owner can turn it off", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  const home = join(work, "home");
  await linuxInstall(root, "0.1.0");
  const bytes = await linuxPackage(work, "0.2.0");
  const name = "formicand-agent-0.2.0-linux-x64.tar.gz";
  const github = fakeGithub([release("0.2.0")], {
    [download("v0.2.0", name)]: bytes,
    [download("v0.2.0", `${name}.sha256`)]: `${sha256(bytes)}  ${name}\n`
  });
  let idle = false;
  const { updater, restarts } = linuxUpdater(t, { home, root, github, idle: () => idle });
  // Devices following the service hear each step.
  const heard = [];
  updater.on("change", (status) => heard.push(status.state));
  await updater.open();
  await updater.check();
  await until(() => updater.status().state === "ready");
  assert.deepEqual(restarts, []);
  for (const state of ["checking", "downloading", "ready"]) assert.ok(heard.includes(state), heard.join());
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));

  assert.equal((await updater.setAuto(false)).auto, false);
  assert.deepEqual(JSON.parse(await readFile(join(home, "update.json"), "utf8")), { auto: false });
  idle = true;
  // Turning it back on puts the downloaded version in place now that the brain is idle.
  await updater.setAuto(true);
  await until(() => restarts.length === 1);
  assert.ok(heard.includes("installing"), heard.join());
  assert.equal(await readlink(join(root, "current")), join("versions", "0.2.0"));

  // A later start reads the setting.
  const again = new Updater({
    product: QUEEN,
    home,
    version: "0.2.0",
    repository,
    installation: { kind: "manual", reason: "test" },
    releasesUrl: "",
    idle: () => true,
    restart: () => assert.fail("no restart")
  });
  await updater.setAuto(false);
  await again.open();
  assert.equal(again.status().auto, false);
  await assert.rejects(again.check(), /关掉了检查更新/);
});

test("a copy that cannot replace itself only names the release page", async (t) => {
  const work = await temporary(t);
  const github = fakeGithub([release("0.2.0")], {});
  const updater = new Updater({
    product: QUEEN,
    home: work,
    version: "0.1.0",
    repository,
    installation: { kind: "manual", reason: "不是用安装脚本装的" },
    platform: "linux",
    arch: "x64",
    fetch: github.fetch,
    idle: () => true,
    restart: () => assert.fail("no restart")
  });
  t.after(() => updater.close());
  const checked = await updater.check();
  assert.equal(checked.automatic, false);
  assert.equal(checked.latest.version, "0.2.0");
  await assert.rejects(updater.install(), /不是用安装脚本装的.*releases\/tag\/v0\.2\.0/);
  assert.equal(github.requests.length, 2);
});

test("Windows runs the Agent's own setup silently and Mac hands the swap to a script after the App quits", async (t) => {
  const work = await temporary(t);
  const exe = "formicand-agent-0.2.0-win-x64-setup.exe";
  const github = fakeGithub([release("0.2.0", { name: exe })], {
    [download("v0.2.0", exe)]: "setup",
    [download("v0.2.0", `${exe}.sha256`)]: `${sha256("setup")}  ${exe}\n`
  });
  const launched = [];
  const windows = new Updater({
    product: QUEEN,
    home: join(work, "windows"),
    version: "0.1.0",
    repository,
    installation: { kind: "windows", root: join(work, "install") },
    platform: "win32",
    arch: "x64",
    fetch: github.fetch,
    idle: () => true,
    restart: () => assert.fail("the setup program stops the service itself"),
    launch: async (command, args) => {
      launched.push([command, args]);
    }
  });
  t.after(() => windows.close());
  await windows.install();
  await until(() => launched.length === 1);
  assert.deepEqual(launched, [[join(work, "windows", "updates", exe), ["/S"]]]);

  // Mac: the archive is unpacked beside the App and must carry the same signature and the version.
  const zip = "formicand-agent-0.2.0-mac-arm64.zip";
  const mac = fakeGithub([release("0.2.0", { name: zip })], {
    [download("v0.2.0", zip)]: "zip",
    [download("v0.2.0", `${zip}.sha256`)]: `${sha256("zip")}  ${zip}\n`
  });
  const applications = join(work, "Applications");
  await mkdir(join(applications, "Formicand Queen.app"), { recursive: true });
  const commands = [];
  const restarts = [];
  const macLaunched = [];
  const updater = new Updater({
    product: QUEEN,
    home: join(work, "mac"),
    version: "0.1.0",
    repository,
    installation: {
      kind: "mac",
      bundle: join(applications, "Formicand Queen.app"),
      requirement: 'certificate leaf = H"abc"',
      appPid: process.ppid
    },
    platform: "darwin",
    arch: "arm64",
    fetch: mac.fetch,
    exec: async (command, args) => {
      commands.push([command, ...args]);
      const answers = command === "/usr/bin/plutil" || command.endsWith("/node");
      return { stdout: answers ? "0.2.0\n" : "", stderr: "" };
    },
    idle: () => true,
    restart: (code) => restarts.push(code),
    launch: async (command, args) => {
      macLaunched.push([command, args]);
    }
  });
  t.after(() => updater.close());
  await updater.install();
  await until(() => restarts.length === 1);
  assert.deepEqual(restarts, [UPDATE_EXIT_CODE]);
  assert.deepEqual(
    commands.map(([command]) => command),
    [
      "/usr/bin/ditto",
      "/usr/bin/codesign",
      "/usr/bin/plutil",
      join(commands[0][4], "Formicand Queen.app/Contents/Resources/node/bin/node")
    ]
  );
  assert.equal((await readFile(join(work, "mac", "updates", "attempt"), "utf8")).trim(), "0.2.0");
  assert.ok(commands[1].includes('-R=certificate leaf = H"abc"'));
  const [[shell, args]] = macLaunched;
  assert.equal(shell, "/bin/sh");
  assert.equal(args[3], String(process.ppid));
  assert.equal(args[4], join(applications, "Formicand Queen.app"));
  assert.ok(args[5].startsWith(join(applications, ".formicand-agent-update-")));
});

test("Linux setup installs the command and the login service for this user, and uninstall removes them but not the data", async (t) => {
  const work = await temporary(t);
  const home = join(work, "home with space");
  const env = { PATH: "/usr/bin" };
  const root = join(home, ".local/share/formicand-agent");
  await linuxInstall(root, "0.0.8");
  await linuxInstall(root, "0.0.9");
  const appRoot = await linuxInstall(root, "0.1.0");
  // The install script leaves the new version unpacked; `current` still names the one before it.
  execFileSync("ln", ["-sfn", join("versions", "0.0.9"), join(root, "current")]);
  const commands = [];
  const exec = async (command, args) => {
    commands.push([command, ...args].join(" "));
  };
  const target = { product: QUEEN, platform: "linux", env, home, appRoot, exec };
  const done = await setupInstall(target);
  assert.equal(done.version, "0.1.0");
  assert.ok(done.supervisor);
  assert.equal(done.onPath, false);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));
  assert.deepEqual((await readdir(join(root, "versions"))).sort(), ["0.0.9", "0.1.0"]);
  const queen = join(home, ".local/bin/queen");
  assert.equal(done.command, queen);
  const launcher = await readFile(queen, "utf8");
  assert.match(
    launcher,
    new RegExp(`exec '${root}/current/node/bin/node' '${root}/current/app/dist/agent/cli\\.js' "\\$@"`)
  );
  assert.equal((await lstat(queen)).mode & 0o777, 0o755);
  const unit = await readFile(join(home, ".config/systemd/user/formicand-agent.service"), "utf8");
  assert.match(
    unit,
    new RegExp(
      `^ExecStart="${root}/current/node/bin/node" "${root}/current/app/dist/agent/cli\\.js" serve$`,
      "m"
    )
  );
  assert.match(unit, /^Restart=always$/m);
  // Giving up on a version that keeps failing starts the rollback, which setup also writes.
  assert.match(unit, /^OnFailure=formicand-agent-rollback\.service$/m);
  assert.match(
    await readFile(join(home, ".config/systemd/user/formicand-agent-rollback.service"), "utf8"),
    /^ExecStart=\/bin\/sh ".*\/recover\.sh"$/m
  );
  assert.equal((await lstat(join(root, "recover.sh"))).mode & 0o777, 0o755);
  assert.deepEqual(commands, [
    "systemctl --user show-environment",
    "systemctl --user daemon-reload",
    "systemctl --user reset-failed formicand-agent.service",
    "systemctl --user enable formicand-agent.service",
    "systemctl --user restart formicand-agent.service"
  ]);
  await assert.rejects(setupInstall({ ...target, appRoot: work }), /安装脚本解开的版本/);

  // Without a user manager the owner is told to start it.
  const quiet = await setupInstall({
    ...target,
    env: { PATH: join(home, ".local/bin") },
    exec: async () => {
      throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
    }
  });
  assert.equal(quiet.supervisor, undefined);
  assert.equal(quiet.onPath, true);

  // An install from before the command was called `queen` has it under the old name.
  await writeFile(join(home, ".local/bin/formicand-agent"), launcher, { mode: 0o755 });
  await mkdir(join(home, ".formicand-agent"));
  commands.length = 0;
  await uninstall(target);
  assert.deepEqual(commands, [
    "systemctl --user show-environment",
    "systemctl --user disable --now formicand-agent.service",
    "systemctl --user daemon-reload"
  ]);
  assert.deepEqual((await readdir(home, { recursive: true })).sort(), [
    ".config",
    ".config/systemd",
    ".config/systemd/user",
    ".formicand-agent",
    ".local",
    ".local/bin",
    ".local/share"
  ]);
});

test("work a service leaves behind outlives its restarts, but not its removal", async (t) => {
  const { SERVER } = await import("../dist/src/server-edition/product.js");
  assert.match(serviceUnit({ root: "/srv/f", product: SERVER }), /^KillMode=process$/m);
  assert.doesNotMatch(serviceUnit(installed("/srv/q")), /KillMode/);
  const home = await temporary(t);
  const appRoot = await linuxInstall(join(home, ".local/share/formicand-server"), "0.2.0");
  const commands = [];
  const target = {
    product: SERVER,
    platform: "linux",
    env: {},
    home,
    appRoot,
    exec: async (command, args) => {
      if (args[1] === "show") return { stdout: "7\n", stderr: "" };
      commands.push(args.slice(1).join(" "));
      return { stdout: "", stderr: "" };
    }
  };
  await setupInstall(target);
  commands.length = 0;
  await uninstall(target);
  assert.deepEqual(commands, [
    "show-environment",
    "kill formicand-server.service",
    "disable --now formicand-server.service",
    "daemon-reload"
  ]);
});

test("the service and later terminals use the data home and the PATH it was installed with", async (t) => {
  const home = await temporary(t);
  const root = join(home, ".local/share/formicand-agent");
  const appRoot = await linuxInstall(root, "0.2.0");
  const exec = async () => {};
  const env = { PATH: "/opt/node/bin:/usr/bin", FORMICAND_AGENT_HOME: join(home, "data") };
  await setupInstall({ ...queen, home, appRoot, env, exec });
  const bare = { PATH: "/usr/bin:/bin" };
  await useInstalledHome(QUEEN, appRoot, bare);
  assert.equal(bare.FORMICAND_AGENT_HOME, join(home, "data"));
  assert.equal(await searchPath(root, bare), "/opt/node/bin:/usr/bin:/bin");
  // What a terminal says goes first.
  const other = { FORMICAND_AGENT_HOME: "/elsewhere" };
  await useInstalledHome(QUEEN, appRoot, other);
  assert.equal(other.FORMICAND_AGENT_HOME, "/elsewhere");
  // An upgrade from a plain terminal keeps the data home, as the command has it by then.
  await setupInstall({ ...queen, home, appRoot, env: bare, exec });
  const later = {};
  await useInstalledHome(QUEEN, appRoot, later);
  assert.equal(later.FORMICAND_AGENT_HOME, join(home, "data"));
});

test("setup asks its questions again where the login cannot have the service", async (t) => {
  const home = await temporary(t);
  const appRoot = await linuxInstall(join(home, ".local/share/formicand-agent"), "0.2.0");
  const target = { ...queen, home, appRoot, asked: false };
  const none = async () => {
    throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
  };
  assert.equal(await toInstall({ ...target, exec: none }), false);
  assert.equal(await toInstall({ ...target, exec: async () => {} }), true);
});

test("a service that does not answer is still stopped and restarted by the system", async () => {
  const calls = [];
  let answers = false;
  const service = (kind) => ({
    label: "Queen",
    command: "queen",
    manager: {
      kind,
      restart: async (pid) => {
        calls.push(pid);
        answers = true;
      }
    },
    running: async () => {
      if (!answers) throw new NotAnsweringError("没有回应");
      return { pid: 9 };
    },
    print: (text) => calls.push(text)
  });
  await assert.rejects(controlService(service("service"), "start"), /没有回应；运行 queen restart/);
  // One the system does not run is not touched.
  await assert.rejects(controlService(service("manual"), "restart"), /没有回应$/);
  await controlService(service("service"), "restart");
  assert.deepEqual(calls, ["Queen 没有回应，由系统结束它，最多要一分钟。", undefined, "Queen 已重启。"]);
});

test("removing an install ends what was started from it by hand", { skip: !unix }, async (t) => {
  const root = await temporary(t);
  const program = join(root, "node");
  await copyFile(process.execPath, program, constants.COPYFILE_FICLONE);
  const wait = ["-e", "setTimeout(() => {}, 60000)"];
  const [inside, outside] = [program, process.execPath].map((node) => spawn(node, wait, { stdio: "ignore" }));
  t.after(() => outside.kill());
  await Promise.all([once(inside, "spawn"), once(outside, "spawn")]);
  const ended = once(inside, "exit");
  await endProgramsIn(root, runCommand, process.platform);
  assert.deepEqual(await ended, [null, "SIGTERM"]);
  assert.equal(outside.exitCode ?? outside.signalCode, null);
});

test("the edition with a window keeps its place", async (t) => {
  const home = await temporary(t);
  const appRoot = await linuxInstall(join(home, ".local/share/formicand-agent"), "0.2.0");
  await mkdir(join(home, "Applications/Formicand Queen.app"), { recursive: true });
  await assert.rejects(
    setupInstall({ ...queen, platform: "darwin", home, appRoot, exec: () => assert.fail("nothing runs") }),
    /已经装了带窗口的 Queen/
  );
});

test("the Mac App keeps the command pointing at itself, once it is installed", async (t) => {
  const home = await temporary(t);
  const command = join(home, ".local/bin/queen");
  const installed = join(home, "Applications/Formicand Queen.app");
  const write = (app) =>
    writeAppCommand({ ...queen, platform: "darwin", home, appRoot: join(app, "Contents/Resources/app") });
  // From the disk image, or a copy elsewhere, nothing is written.
  assert.equal(await write("/Volumes/Formicand/Formicand Queen.app"), undefined);
  assert.equal(await write(join(home, "Downloads/Formicand Queen.app")), undefined);
  assert.equal(await write(installed), command);
  assert.equal(
    await readFile(command, "utf8"),
    `#!/bin/sh\nexec '${installed}/Contents/Resources/node/bin/node' '${installed}/Contents/Resources/app/dist/agent/cli.js' "$@"\n`
  );
  assert.equal(await write(installed), undefined);
  // Another program of that name stays.
  await writeFile(command, "#!/bin/sh\necho other\n");
  assert.equal(await write(installed), undefined);
  assert.equal(await readFile(command, "utf8"), "#!/bin/sh\necho other\n");
});

test("a first install on Linux starts a service systemd has never loaded", async (t) => {
  const home = await temporary(t);
  const appRoot = await linuxInstall(join(home, ".local/share/formicand-agent"), "0.2.0");
  const commands = [];
  const fails = (stderr) => async (command, args) => {
    commands.push(args[1]);
    if (args[1] === "reset-failed") throw Object.assign(new Error("Command failed"), { code: 1, stderr });
  };
  const options = { ...queen, appRoot, home };
  // What systemctl 252 answers for a unit it has not loaded.
  await setupInstall({
    ...options,
    exec: fails("Failed to reset failed state of unit x: Unit x not loaded.\n")
  });
  assert.deepEqual(commands.slice(-3), ["reset-failed", "enable", "restart"]);
  await assert.rejects(setupInstall({ ...options, exec: fails("Access denied\n") }), /Command failed/);
});

test("another program called queen is left alone, by setup and by uninstall", async (t) => {
  const home = await temporary(t);
  const root = join(home, ".local/share/formicand-agent");
  const appRoot = await linuxInstall(root, "0.2.0");
  const theirs = join(home, ".local/bin/queen");
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(theirs, "#!/bin/sh\necho chess\n", { mode: 0o755 });
  const options = {
    ...queen,
    env: { PATH: join(home, ".local/bin") },
    home,
    appRoot,
    exec: async () => {}
  };
  const done = await setupInstall(options);
  assert.equal(done.command, join(root, "queen"));
  assert.equal(done.onPath, false);
  assert.match(await readFile(done.command, "utf8"), /cli\.js' "\$@"/);
  await uninstall(options);
  assert.equal(await readFile(theirs, "utf8"), "#!/bin/sh\necho chess\n");
});

test("one update goes in place once, however many ways it is asked for", async (t) => {
  const work = await temporary(t);
  const exe = "formicand-agent-0.2.0-win-x64-setup.exe";
  const github = fakeGithub([release("0.2.0", { name: exe })], {
    [download("v0.2.0", exe)]: "setup",
    [download("v0.2.0", `${exe}.sha256`)]: `${sha256("setup")}  ${exe}\n`
  });
  const launched = [];
  const updater = new Updater({
    product: QUEEN,
    home: work,
    version: "0.1.0",
    repository,
    installation: { kind: "windows", root: join(work, "install") },
    platform: "win32",
    arch: "x64",
    fetch: github.fetch,
    idle: () => true,
    restart: () => assert.fail("no restart on Windows"),
    launch: async (command, args) => {
      launched.push([command, args]);
    }
  });
  t.after(() => updater.close());
  // Automatic updates are on and the brain is idle, so the check's own download would also put it in place.
  await Promise.all([updater.check(), updater.install(), updater.install()]);
  await until(() => launched.length >= 1);
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(launched.length, 1);
  assert.equal((await updater.install()).state, "installing");
  assert.equal(launched.length, 1);
});

test("a release that comes out while one goes in place does not take its package away", async (t) => {
  const work = await temporary(t);
  const exe = (version) => `formicand-agent-${version}-win-x64-setup.exe`;
  const files = Object.fromEntries(
    ["0.2.0", "0.3.0"].flatMap((version) => [
      [download(`v${version}`, exe(version)), `setup ${version}`],
      [download(`v${version}`, `${exe(version)}.sha256`), `${sha256(`setup ${version}`)}  ${exe(version)}\n`]
    ])
  );
  const releases = [release("0.2.0", { name: exe("0.2.0") })];
  const github = fakeGithub(releases, files);
  let held;
  let idle = false;
  const launched = [];
  const updater = new Updater({
    product: QUEEN,
    home: work,
    version: "0.1.0",
    repository,
    installation: { kind: "windows", root: join(work, "install") },
    platform: "win32",
    arch: "x64",
    fetch: async (url) => {
      if (url.startsWith("https://api.github.com/")) await held?.promise;
      return github.fetch(url);
    },
    idle: () => idle,
    restart: () => assert.fail("no restart on Windows"),
    launch: async (command) => {
      launched.push(command);
    }
  });
  t.after(() => updater.close());
  await updater.check();
  await until(() => updater.status().state === "ready");
  held = Promise.withResolvers();
  const asked = updater.install();
  idle = true;
  await updater.setAuto(true);
  await until(() => updater.status().state === "installing");
  releases.unshift(release("0.3.0", { name: exe("0.3.0") }));
  held.resolve();
  assert.equal((await asked).state, "installing");
  await until(() => launched.length === 1);
  assert.match(launched[0], /0\.2\.0/);
  assert.equal(await readFile(launched[0], "utf8"), "setup 0.2.0");
  assert.deepEqual(
    github.requests.filter((url) => url.includes("v0.3.0")),
    []
  );
});

test("the way back leads to the version that runs, not to one installed by hand since", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  await linuxInstall(root, "0.1.0");
  const bytes = await linuxPackage(work, "0.2.0");
  const name = linuxPackageName("0.2.0");
  const github = fakeGithub([release("0.2.0")], {
    [download("v0.2.0", name)]: bytes,
    [download("v0.2.0", `${name}.sha256`)]: `${sha256(bytes)}  ${name}\n`
  });
  const { updater, restarts } = linuxUpdater(t, { home: join(work, "home"), root, github });
  await linuxInstall(root, "0.1.5");
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.5"));
  await updater.install();
  await until(() => restarts.length === 1);
  assert.equal(await readlink(join(root, "previous")), join("versions", "0.1.0"));
});

test("stopping a service leaves alone whoever has its number afterwards", { skip: !unix }, async (t) => {
  // Stands in for the program that is given the number once the service has ended.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => other.kill("SIGKILL"));
  await once(other, "spawn");
  let runs = true;
  const calls = [];
  const service = systemd({
    paths: { root: "/srv/install", product: QUEEN },
    env: {},
    home: "/srv/owner",
    platform: "linux",
    exec: async (_command, [, action, unit]) => {
      calls.push(`${action} ${unit}`);
      if (action === "stop" && unit === "formicand-agent.service") runs = false;
      return { stdout: action === "show" ? `${runs ? other.pid : 0}\n` : "", stderr: "" };
    }
  });
  await service.stop(other.pid);
  assert.equal(calls[0], "stop formicand-agent-rollback.service");
  assert.equal(calls.at(-1), "stop formicand-agent.service");
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(other.exitCode ?? other.signalCode, null);
});

test("a start below the version it was updating to records that version as failed", async (t) => {
  const home = await temporary(t);
  await mkdir(join(home, "updates"));
  await writeFile(join(home, "updates", "attempt"), "0.2.0\n");
  const options = {
    home,
    repository,
    installation: { kind: "manual", reason: "test" },
    releasesUrl: "",
    idle: () => true,
    restart: () => assert.fail("no restart")
  };
  const failed = new Updater({ ...options, version: "0.1.0" });
  await failed.open();
  assert.equal(failed.status().state, "failed");
  assert.match(failed.status().error, /上次更新到 0\.2\.0 没有成功/);
  assert.equal((await readFile(join(home, "updates", "failed"), "utf8")).trim(), "0.2.0");
  assert.deepEqual((await readdir(join(home, "updates"))).sort(), ["failed"]);

  await writeFile(join(home, "updates", "attempt"), "0.2.0\n");
  const reached = new Updater({ ...options, version: "0.2.0" });
  await reached.open();
  assert.equal(reached.status().state, "idle");
  assert.deepEqual((await readdir(join(home, "updates"))).sort(), ["failed"]);
});

test("the Mac service hands over only while the App that started it still runs", async (t) => {
  const work = await temporary(t);
  const zip = "formicand-agent-0.2.0-mac-arm64.zip";
  const github = fakeGithub([release("0.2.0", { name: zip })], {
    [download("v0.2.0", zip)]: "zip",
    [download("v0.2.0", `${zip}.sha256`)]: `${sha256("zip")}  ${zip}\n`
  });
  await mkdir(join(work, "Formicand Queen.app"));
  const updater = new Updater({
    product: QUEEN,
    home: join(work, "home"),
    version: "0.1.0",
    repository,
    installation: { kind: "mac", bundle: join(work, "Formicand Queen.app"), requirement: "r", appPid: 1 },
    platform: "darwin",
    arch: "arm64",
    fetch: github.fetch,
    exec: async () => assert.fail("nothing is unpacked"),
    idle: () => true,
    restart: () => assert.fail("no restart"),
    launch: async () => assert.fail("no swap")
  });
  t.after(() => updater.close());
  await updater.install();
  await until(() => updater.status().state === "failed");
  assert.match(updater.status().error, /拉起服务的 App 已经不在了/);
  assert.deepEqual(await readdir(work), ["Formicand Queen.app", "home"]);
});

test("a Linux update keeps the way back until the new version has kept running, and the rollback takes it", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  const home = join(work, "home");
  await linuxInstall(root, "0.1.0");
  const bytes = await linuxPackage(work, "0.2.0");
  const name = "formicand-agent-0.2.0-linux-x64.tar.gz";
  const github = fakeGithub([release("0.2.0")], {
    [download("v0.2.0", name)]: bytes,
    [download("v0.2.0", `${name}.sha256`)]: `${sha256(bytes)}  ${name}\n`
  });
  const { updater, restarts } = linuxUpdater(t, { home, root, github });
  await updater.install();
  await until(() => restarts.length === 1);
  assert.equal(await readlink(join(root, "previous")), join("versions", "0.1.0"));
  assert.equal(await readlink(join(root, "current")), join("versions", "0.2.0"));

  // The new version keeps failing; systemd starts the rollback with the previous version's program.
  const commands = [];
  const failed = await rollBack({
    ...queen,
    appRoot: join(root, "versions", "0.1.0", "app"),
    exec: async (command, args) => {
      commands.push([command, ...args].join(" "));
    }
  });
  assert.equal(failed, "0.2.0");
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));
  await assert.rejects(lstat(join(root, "previous")), { code: "ENOENT" });
  assert.deepEqual(commands, [
    "systemctl --user reset-failed formicand-agent.service",
    "systemctl --user start formicand-agent.service"
  ]);
  assert.equal(
    await rollBack({ ...queen, appRoot: join(root, "versions", "0.1.0", "app"), exec: async () => {} }),
    undefined
  );

  // The old version, started again, records the version it went back from.
  const back = new Updater({
    product: QUEEN,
    home,
    version: "0.1.0",
    repository,
    installation: linuxInstallation(root),
    exec: linuxExec(),
    releasesUrl: "",
    idle: () => true,
    restart: () => assert.fail("no restart")
  });
  t.after(() => back.close());
  await back.open();
  assert.match(back.status().error, /新版本 0\.2\.0 起不来，已退回 0\.1\.0/);
  assert.equal((await readFile(join(home, "updates", "failed"), "utf8")).trim(), "0.2.0");
  await assert.rejects(lstat(join(root, "rolled-back")), { code: "ENOENT" });

  // A new version that keeps running drops the way back.
  await linuxInstall(root, "0.2.0");
  execFileSync("ln", ["-sfn", join("versions", "0.1.0"), join(root, "previous")]);
  const kept = new Updater({
    product: QUEEN,
    home,
    version: "0.2.0",
    repository,
    installation: linuxInstallation(root),
    exec: linuxExec(),
    releasesUrl: "",
    idle: () => true,
    restart: () => assert.fail("no restart"),
    confirmMs: 20
  });
  t.after(() => kept.close());
  await kept.open();
  assert.ok(Date.parse((await readFile(join(root, "trial-started"), "utf8")).trim()) <= Date.now());
  await until(() => {
    try {
      execFileSync("test", ["-L", join(root, "previous")]);
      return false;
    } catch {
      return true;
    }
  });

  // A way back kept for over a day, or to a version that is gone, is dropped at the next start.
  const startAgain = async () => {
    const again = new Updater({
      product: QUEEN,
      home,
      version: "0.2.0",
      repository,
      installation: linuxInstallation(root),
      exec: linuxExec(),
      releasesUrl: "",
      idle: () => true,
      restart: () => assert.fail("no restart"),
      confirmMs: 60_000
    });
    t.after(() => again.close());
    await again.open();
  };
  execFileSync("ln", ["-sfn", join("versions", "0.1.0"), join(root, "previous")]);
  await writeFile(join(root, "trial-started"), new Date(Date.now() - 90_000).toISOString());
  await startAgain();
  // Short runs do not add up to a confirmation.
  assert.equal(await readlink(join(root, "previous")), join("versions", "0.1.0"));
  await writeFile(join(root, "trial-started"), new Date(Date.now() - 2 * 86_400_000).toISOString());
  await startAgain();
  await assert.rejects(lstat(join(root, "previous")), { code: "ENOENT" });
  await assert.rejects(lstat(join(root, "trial-started")), { code: "ENOENT" });
  execFileSync("ln", ["-sfn", join("versions", "0.0.1"), join(root, "previous")]);
  await startAgain();
  await assert.rejects(lstat(join(root, "previous")), { code: "ENOENT" });

  // A rollback that finds this version already current only starts the service again.
  execFileSync("ln", ["-sfn", join("versions", "0.1.0"), join(root, "current")]);
  execFileSync("ln", ["-sfn", join("versions", "0.1.0"), join(root, "previous")]);
  commands.length = 0;
  assert.equal(
    await rollBack({
      ...queen,
      appRoot: join(root, "versions", "0.1.0", "app"),
      exec: async (command, args) => {
        commands.push([command, ...args].join(" "));
      }
    }),
    undefined
  );
  await assert.rejects(lstat(join(root, "previous")), { code: "ENOENT" });
  assert.deepEqual(commands, [
    "systemctl --user reset-failed formicand-agent.service",
    "systemctl --user start formicand-agent.service"
  ]);
});

test("each start writes the units and scripts this version needs, reloading systemd only on a change", async (t) => {
  const work = await temporary(t);
  const root = join(work, "install");
  await linuxInstall(root, "0.1.0");
  const systemctl = [];
  const open = async () => {
    const updater = new Updater({
      product: QUEEN,
      home: join(work, "home"),
      version: "0.1.0",
      repository,
      installation: linuxInstallation(root, systemctl),
      exec: linuxExec(),
      releasesUrl: "",
      idle: () => true,
      restart: () => assert.fail("no restart")
    });
    t.after(() => updater.close());
    await updater.open();
  };
  await open();
  assert.deepEqual(systemctl, ["--user daemon-reload"]);
  const { paths } = linuxInstallation(root);
  const units = join(work, "user/.config/systemd/user");
  assert.equal(await readFile(join(units, "formicand-agent.service"), "utf8"), serviceUnit(paths));
  assert.equal(await readFile(join(units, "formicand-agent-rollback.service"), "utf8"), rollbackUnit(paths));
  assert.equal(await readFile(join(root, "recover.sh"), "utf8"), recoverScript(paths));
  await open();
  assert.deepEqual(systemctl, ["--user daemon-reload"]);
  // Written through a rename, nothing half-written is left beside them.
  assert.ok(!(await readdir(root)).some((name) => name.endsWith(".new")));
});

test("a service that keeps failing goes back while an update keeps the previous version, and is retried otherwise", async (t) => {
  // systemd would expand $ and % in a path.
  assert.match(
    serviceUnit(installed("/srv/o$x%y")),
    /^ExecStart="\/srv\/o\$\$x%%y\/current\/node\/bin\/node"/m
  );
  assert.match(serviceUnit(installed("/srv/owner")), /^OnFailure=formicand-agent-rollback\.service$/m);
  assert.match(rollbackUnit(installed("/srv/o$x")), /^ExecStart=\/bin\/sh "\/srv\/o\$\$x\/recover\.sh"$/m);
  // The script itself, run with stand-ins for the previous version's program and systemctl.
  const work = await temporary(t);
  const root = join(work, "it's here");
  await mkdir(join(root, "versions", "0.1.0", "node", "bin"), { recursive: true });
  await mkdir(join(work, "bin"));
  const log = join(work, "log");
  await writeFile(
    join(root, "versions", "0.1.0", "node", "bin", "node"),
    `#!/bin/sh\necho "previous $*" >> '${log}'\n`,
    { mode: 0o755 }
  );
  await writeFile(join(work, "bin", "systemctl"), `#!/bin/sh\necho "systemctl $*" >> '${log}'\n`, {
    mode: 0o755
  });
  await writeFile(join(work, "bin", "sleep"), "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(root, "recover.sh"), recoverScript(installed(root)));
  const env = { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}` };
  const lines = async () => {
    const text = (await readFile(log, "utf8")).trim().split("\n");
    await rm(log);
    return text;
  };
  const retried = [
    "systemctl --user reset-failed formicand-agent.service",
    "systemctl --user start formicand-agent.service"
  ];
  const rollback = `previous ${join(root, "previous", "app", "dist", "agent", "cli.js")} rollback`;
  execFileSync("/bin/sh", [join(root, "recover.sh")], { env });
  assert.deepEqual(await lines(), retried);
  // A link to a version that is gone is retried like no link at all.
  execFileSync("ln", ["-s", join("versions", "0.0.1"), join(root, "previous")]);
  execFileSync("/bin/sh", [join(root, "recover.sh")], { env });
  assert.deepEqual(await lines(), retried);
  execFileSync("ln", ["-sfn", join("versions", "0.1.0"), join(root, "previous")]);
  execFileSync("/bin/sh", [join(root, "recover.sh")], { env });
  assert.deepEqual(await lines(), [rollback]);
  // A rollback that fails still leaves the service retried.
  await writeFile(
    join(root, "versions", "0.1.0", "node", "bin", "node"),
    `#!/bin/sh\necho "previous $*" >> '${log}'\nexit 1\n`,
    { mode: 0o755 }
  );
  execFileSync("/bin/sh", [join(root, "recover.sh")], { env });
  assert.deepEqual(await lines(), [rollback, ...retried]);
});
