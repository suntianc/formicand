import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setupLinux, uninstallLinux } from "../dist/agent/linux-install.js";
import {
  agentPackageName,
  compareVersions,
  detectInstallation,
  newestRelease,
  Updater,
  UPDATE_EXIT_CODE
} from "../dist/agent/update.js";

const repository = { owner: "fixture-owner", repo: "formicand" };
const download = (tag, name) => `https://github.com/fixture-owner/formicand/releases/download/${tag}/${name}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A release as GitHub lists it, with this platform's package and checksum unless told otherwise. */
function release(version, { name = agentPackageName(version, "linux", "x64"), draft = false, assets } = {}) {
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
  assert.equal(agentPackageName("1.0.0", "darwin", "arm64"), "formicand-agent-1.0.0-mac-arm64.zip");
  assert.equal(agentPackageName("1.0.0", "win32", "x64"), "formicand-agent-1.0.0-win-x64-setup.exe");
  assert.equal(agentPackageName("1.0.0", "linux", "arm64"), "formicand-agent-1.0.0-linux-arm64.tar.gz");
  assert.equal(agentPackageName("1.0.0", "darwin", "x64"), undefined);
});

test("the newest release above this one with this platform's package wins, from its own downloads only", () => {
  const options = {
    current: "0.1.0",
    repository,
    packageName: (version) => agentPackageName(version, "linux", "x64")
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
  assert.deepEqual(await detectInstallation({ appRoot, platform: "linux", env: { INVOCATION_ID: "x" } }), {
    kind: "linux",
    root
  });
  assert.equal((await detectInstallation({ appRoot, platform: "linux", env: {} })).kind, "manual");
  assert.equal(
    (await detectInstallation({ appRoot: root, platform: "linux", env: { INVOCATION_ID: "x" } })).kind,
    "manual"
  );
  assert.match(
    (await detectInstallation({ appRoot: "/srv/owner/formicand", platform: "darwin", env: {} })).reason,
    /Formicand Agent\.app/
  );
  const windows = join(root, "win");
  await mkdir(join(windows, "node"), { recursive: true });
  await mkdir(join(windows, "app"));
  await writeFile(join(windows, "node", "node.exe"), "");
  assert.equal(
    (await detectInstallation({ appRoot: join(windows, "app"), platform: "win32", env: {} })).kind,
    "manual"
  );
  await writeFile(join(windows, "Uninstall Formicand Agent.exe"), "");
  assert.deepEqual(await detectInstallation({ appRoot: join(windows, "app"), platform: "win32", env: {} }), {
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
  await writeFile(join(source, "node/bin/node"), "#!/bin/sh\n");
  const archive = join(work, `${version}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "-C", source, "node", "app"]);
  return readFile(archive);
}

function linuxUpdater(t, { home, root, github, idle = () => true, version = "0.1.0" }) {
  const restarts = [];
  const updater = new Updater({
    home,
    version,
    repository,
    installation: { kind: "linux", root },
    platform: "linux",
    arch: "x64",
    fetch: github.fetch,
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
  assert.deepEqual(await readdir(join(home, "updates")), []);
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
  await updater.open();
  await updater.check();
  await until(() => updater.status().state === "ready");
  assert.deepEqual(restarts, []);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));

  assert.equal((await updater.setAuto(false)).auto, false);
  assert.deepEqual(JSON.parse(await readFile(join(home, "update.json"), "utf8")), { auto: false });
  idle = true;
  // Turning it back on puts the downloaded version in place now that the brain is idle.
  await updater.setAuto(true);
  await until(() => restarts.length === 1);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.2.0"));

  // A later start reads the setting.
  const again = new Updater({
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
    home: join(work, "windows"),
    version: "0.1.0",
    repository,
    installation: { kind: "windows", root: join(work, "install") },
    platform: "win32",
    arch: "x64",
    fetch: github.fetch,
    idle: () => true,
    restart: () => assert.fail("the setup program stops the service itself"),
    launch: (command, args) => launched.push([command, args])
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
  await mkdir(join(applications, "Formicand Agent.app"), { recursive: true });
  const commands = [];
  const restarts = [];
  const macLaunched = [];
  const updater = new Updater({
    home: join(work, "mac"),
    version: "0.1.0",
    repository,
    installation: {
      kind: "mac",
      bundle: join(applications, "Formicand Agent.app"),
      requirement: 'certificate leaf = H"abc"'
    },
    platform: "darwin",
    arch: "arm64",
    fetch: mac.fetch,
    exec: async (command, args) => {
      commands.push([command, ...args]);
      return { stdout: command === "/usr/bin/plutil" ? "0.2.0\n" : "", stderr: "" };
    },
    idle: () => true,
    restart: (code) => restarts.push(code),
    launch: (command, args) => macLaunched.push([command, args])
  });
  t.after(() => updater.close());
  await updater.install();
  await until(() => restarts.length === 1);
  assert.deepEqual(restarts, [UPDATE_EXIT_CODE]);
  assert.deepEqual(
    commands.map(([command]) => command),
    ["/usr/bin/ditto", "/usr/bin/codesign", "/usr/bin/plutil"]
  );
  assert.ok(commands[1].includes('-R=certificate leaf = H"abc"'));
  const [[shell, args]] = macLaunched;
  assert.equal(shell, "/bin/sh");
  assert.equal(args[3], String(process.ppid));
  assert.equal(args[4], join(applications, "Formicand Agent.app"));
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
  const run = async (command, args) => {
    commands.push([command, ...args].join(" "));
  };
  const done = await setupLinux({ appRoot, env, home, run });
  assert.equal(done.version, "0.1.0");
  assert.equal(done.service, true);
  assert.equal(done.onPath, false);
  assert.equal(await readlink(join(root, "current")), join("versions", "0.1.0"));
  assert.deepEqual((await readdir(join(root, "versions"))).sort(), ["0.0.9", "0.1.0"]);
  const launcher = await readFile(join(home, ".local/bin/formicand-agent"), "utf8");
  assert.match(
    launcher,
    new RegExp(`exec '${root}/current/node/bin/node' '${root}/current/app/dist/agent/cli\\.js' "\\$@"`)
  );
  assert.equal((await lstat(join(home, ".local/bin/formicand-agent"))).mode & 0o777, 0o755);
  const unit = await readFile(join(home, ".config/systemd/user/formicand-agent.service"), "utf8");
  assert.match(
    unit,
    new RegExp(
      `^ExecStart="${root}/current/node/bin/node" "${root}/current/app/dist/agent/cli\\.js" serve$`,
      "m"
    )
  );
  assert.match(unit, /^Restart=always$/m);
  assert.deepEqual(commands, [
    "systemctl --user show-environment",
    "systemctl --user daemon-reload",
    "systemctl --user enable formicand-agent.service",
    "systemctl --user restart formicand-agent.service"
  ]);
  await assert.rejects(setupLinux({ appRoot: work, env, home, run }), /安装脚本解开的版本/);

  // Without a user manager the files are still written and the owner is told to start it.
  const quiet = await setupLinux({
    appRoot,
    env: { PATH: join(home, ".local/bin") },
    home,
    run: async () => {
      throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
    }
  });
  assert.equal(quiet.service, false);
  assert.equal(quiet.onPath, true);

  await mkdir(join(home, ".formicand-agent"));
  commands.length = 0;
  await uninstallLinux({ env, home, run });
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
