import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dropInheritedSettings } from "../dist/agent/environment.js";
import { serviceToReplace } from "../dist/agent/commands/run.js";
import { QUEEN } from "../dist/agent/product.js";
import { rollBack, setupInstall, uninstall, writeAppCommand } from "../dist/src/kit/install/setup.js";
import { keeper, pathScript } from "../dist/src/kit/install/windows.js";
import { extract, installPaths } from "../dist/src/kit/install/versions.js";
import { AgentNotRunningError, UnprovenAgentError } from "../dist/src/kit/link/local.js";
import { SERVER } from "../dist/src/server-edition/product.js";

/**
 * A user's Windows as far as an install sees it: the registry's Run entry, the
 * scheduled task, and a keeper that is there from its start until `stop` says
 * otherwise. What PowerShell and the keeper really do needs Windows.
 */
async function windows(t, product) {
  const home = await mkdtemp(join(tmpdir(), "fw-"));
  const env = { LOCALAPPDATA: join(home, "Local"), USERDOMAIN: "PC", USERNAME: "张三" };
  const root = join(env.LOCALAPPDATA, product.id);
  const ran = [];
  const scripts = [];
  const system = { atLogin: false, task: false, admin: false, app: "" };
  const fail = () => {
    throw Object.assign(new Error("not found"), { code: 1 });
  };
  const exec = async (command, args) => {
    if (command === "powershell.exe" && args.at(-1).includes("InstallLocation")) {
      assert.ok(args.at(-1).includes(`'${product.app.windows.key}'`));
      return { stdout: `${Buffer.from(system.app).toString("base64")}\r\n`, stderr: "" };
    } else if (command === "powershell.exe") scripts.push(args.at(-1));
    else if (args[0] === "query" && !system.atLogin) fail();
    else if (args[0] === "/query" && !system.task) fail();
    else if (args[0] === "/delete" && !system.admin) fail();
    else if (args[0] === "add") system.atLogin = args[args.indexOf("/d") + 1];
    else if (args[0] === "delete") system.atLogin = false;
    return { stdout: "", stderr: "" };
  };
  const pid = join(root, "keeper.pid");
  const stops = [];
  const watch = setInterval(async () => {
    if (!existsSync(join(root, "stop")) || !existsSync(pid)) return;
    stops.push(await readFile(join(root, "stop"), "utf8"));
    await rm(join(root, "stop"));
    await rm(pid);
  }, 20);
  t.after(async () => {
    clearInterval(watch);
    await rm(home, { recursive: true, force: true });
  });
  const launch = async (command, args) => {
    ran.push([command, ...args]);
    if (command.endsWith(`${product.id}.exe`)) await writeFile(pid, "1");
  };
  const unpacked = async (version) => {
    const appRoot = join(root, "versions", version, "app");
    await mkdir(appRoot, { recursive: true });
    await writeFile(join(appRoot, "package.json"), JSON.stringify({ version }));
    await writeFile(join(appRoot, "formicand-keeper.exe"), `keeper ${version}`);
    return appRoot;
  };
  const ended = [];
  const end = async (one) => ended.push(one);
  const target = { product, platform: "win32", env, home, exec, launch, end };
  return { root, env, home, system, ran, scripts, stops, ended, unpacked, target };
}

test("Windows setup puts the command on PATH and has the keeper run the service from login", async (t) => {
  const host = await windows(t, SERVER);
  const { root, target } = host;
  const done = await setupInstall({ ...target, appRoot: await host.unpacked("0.2.0") });
  assert.ok(done.supervisor);
  assert.equal(done.command, join(root, "bin", "formicand.cmd"));
  assert.equal(
    await readFile(done.command, "utf8"),
    '@(goto) 2>nul & "%~dp0..\\current\\node\\node.exe" "%~dp0..\\current\\app\\dist\\src\\cli\\server.js" %*\r\n'
  );
  assert.equal(await readlink(join(root, "current")), join(root, "versions", "0.2.0"));
  assert.equal(host.scripts.length, 2);
  assert.ok(host.scripts[0].includes(`$folder = '${join(root, "bin")}'`));
  const program = join(root, "formicand-server.exe");
  assert.equal(await readFile(program, "utf8"), "keeper 0.2.0");
  assert.equal(host.system.atLogin, `"${program}" dist\\src\\cli\\server.js`);
  assert.deepEqual(host.ran, [[program, "dist\\src\\cli\\server.js"]]);
  assert.equal(await done.supervisor.unattended(), false);
  const task = await readFile(join(root, "always-on.ps1"), "utf8");
  assert.ok(task.startsWith("\uFEFF$ErrorActionPreference = 'Stop'\r\n"), "PowerShell 5 needs the mark");
  assert.match(task, /-UserId 'PC\\张三' -LogonType S4U/);

  // Installed again, the running service ends first, and a changed keeper takes the old one's place.
  await setupInstall({ ...target, appRoot: await host.unpacked("0.2.1"), pid: 7 });
  assert.deepEqual([host.stops, host.ended], [["wait"], [7]]);
  assert.equal(await readFile(program, "utf8"), "keeper 0.2.1");
  const aside = async () => (await readdir(root)).filter((name) => name.includes(".exe.old-"));
  assert.equal(await readFile(join(root, (await aside())[0]), "utf8"), "keeper 0.2.0");
  assert.equal(host.ran.length, 2);
  assert.deepEqual((await readdir(join(root, "versions"))).sort(), ["0.2.0", "0.2.1"]);
  // The one moved aside goes with the next that takes its place.
  const [first] = await aside();
  await setupInstall({ ...target, appRoot: await host.unpacked("0.2.2"), pid: 8 });
  assert.equal((await aside()).length, 1);
  assert.notEqual((await aside())[0], first);
});

test("the keeper is told to end a service that does not answer, and starts it again", async (t) => {
  const host = await windows(t, SERVER);
  const { supervisor } = await setupInstall({ ...host.target, appRoot: await host.unpacked("0.2.0") });
  await supervisor.restart(5);
  assert.deepEqual([host.stops, host.ended, host.ran.length], [[], [5], 1]);
  await supervisor.restart(undefined);
  assert.deepEqual([host.stops, host.ended, host.ran.length], [["now"], [5], 2]);
  await supervisor.stop(6);
  assert.deepEqual(
    [host.stops, host.ended],
    [
      ["now", "wait"],
      [5, 6]
    ]
  );
  await supervisor.start();
  await supervisor.start();
  assert.equal(host.ran.length, 3);
  const { paths, ...rest } = { ...host.target, paths: installPaths(SERVER, host.env, host.home, "win32") };
  const by = (env) => keeper({ ...rest, paths, env }).startedThis();
  // Queen drops the settings she would inherit from Formicand, which must leave what the keeper says.
  const source = await readFile("src/kit/install/native/windows-keeper.cs", "utf8");
  const env = { [/EnvironmentVariables\["(\w+)"\]/.exec(source)[1]]: "formicand-server" };
  dropInheritedSettings(env);
  assert.equal(await by(env), true);
  assert.equal(await by({ SERVICE_KEEPER: "formicand-agent" }), false);
});

test("a service started by hand that does not answer ends as well, and nothing else of the install", async (t) => {
  for (const product of [QUEEN, SERVER]) {
    const host = await windows(t, product);
    const appRoot = await host.unpacked("0.2.0");
    const ends = () => host.scripts.splice(0).filter((script) => script.includes("Stop-Process"));
    const { supervisor } = await setupInstall({ ...host.target, appRoot });
    const [script, ...more] = ends();
    assert.deepEqual(more, []);
    assert.ok(script.includes(`$inside = '${host.root}\\'`));
    assert.ok(script.includes(`$_.ProcessId -ne ${process.pid} `));
    assert.ok(!script.includes('"'), "PowerShell gets double quotes as something else");
    // The brain, a chat in a terminal and the Agents a server left at work run from there too.
    const [, entry] = /\[regex\]::Escape\('([^']+)'\) \+ '\.\?\\s\+serve\(\\s\|\$\)'/.exec(script);
    assert.equal(entry, product.entry.replaceAll("/", "\\"));
    await supervisor.restart(undefined);
    assert.deepEqual(ends(), [script]);
    await supervisor.stop(undefined);
    assert.deepEqual(ends(), [script]);
    // One that answers is ended by its number.
    await supervisor.start();
    await supervisor.stop(7);
    assert.deepEqual(ends(), []);
  }
});

test("an install waits for what holds Queen's place to go, and is not done while it stays", async (t) => {
  let there = true;
  const printed = [];
  const ctx = {
    print: (text) => printed.push(text),
    request: () =>
      Promise.reject(there ? new UnprovenAgentError() : new AgentNotRunningError("Queen 没有运行"))
  };
  const stop = async () => setTimeout(() => (there = false), 300);
  assert.equal(await serviceToReplace(ctx, stop), undefined);
  assert.equal(there, false);
  assert.match(printed.join(), /正在结束原来的 Queen/);
  assert.equal(await serviceToReplace(ctx, () => assert.fail("nothing to end")), undefined);

  // Another user's program, which this one may not end.
  there = true;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const refused = assert.rejects(
    serviceToReplace(ctx, async () => {}),
    /没有安装[\s\S]*queen serve/
  );
  let settled = false;
  void refused.then(() => (settled = true));
  while (!settled) {
    t.mock.timers.tick(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await refused;
});

test("a keeper that lost power is not taken for one that runs", async (t) => {
  const host = await windows(t, SERVER);
  const { supervisor } = await setupInstall({ ...host.target, appRoot: await host.unpacked("0.2.0") });
  const pid = join(host.root, "keeper.pid");
  const before = new Date(Date.now() - uptime() * 1000 - 3_600_000);
  await utimes(pid, before, before);
  await supervisor.stop(undefined);
  assert.deepEqual(host.stops, []);
  await supervisor.start();
  assert.equal(host.ran.length, 2);
});

test("Windows uninstall ends what runs from the folder and leaves it to go once the command has ended", async (t) => {
  const host = await windows(t, QUEEN);
  const appRoot = await host.unpacked("0.2.0");
  await setupInstall({ ...host.target, appRoot });
  host.scripts.length = 0;
  host.system.task = true;
  const { root, left } = await uninstall({ ...host.target, appRoot });
  assert.equal(root, host.root);
  // Only an administrator may take away what an administrator added.
  assert.match(left, /schtasks \/delete \/tn formicand-agent \/f/);
  assert.equal(host.system.atLogin, false);
  assert.deepEqual(host.stops, ["now"]);
  assert.equal(existsSync(join(root, "bin", "queen.cmd")), false);
  assert.match(host.scripts[0], /Win32_Process[\s\S]*Stop-Process/);
  assert.doesNotMatch(host.scripts[1], /\+ \$folder/);
  // PowerShell does nothing without a console, so it is not started as the keeper is.
  assert.ok(!host.ran.some(([command]) => command === "powershell.exe"));
  const [, encoded] =
    /Start-Process powershell\.exe -WindowStyle Hidden .* -EncodedCommand (\S+)'$/.exec(
      host.scripts.at(-1)
    ) ?? [];
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, new RegExp(`Wait-Process -Id ${process.pid} `));
  assert.ok(script.includes(`$root = '${root}'`));
  assert.ok(existsSync(root), "this command still runs from it");
});

test("a rollback on Windows points current back", async (t) => {
  const host = await windows(t, SERVER);
  const old = await host.unpacked("0.2.0");
  await setupInstall({ ...host.target, appRoot: old });
  await host.unpacked("0.2.1");
  const { pointVersion } = await import("../dist/src/kit/install/versions.js");
  const paths = installPaths(SERVER, host.env, host.home, "win32");
  await pointVersion(paths, "0.2.0", "previous");
  await pointVersion(paths, "0.2.1");
  assert.equal(await rollBack({ ...host.target, appRoot: old }), "0.2.1");
  assert.equal(await readlink(join(host.root, "current")), join(host.root, "versions", "0.2.0"));
  assert.equal((await readFile(join(host.root, "rolled-back"), "utf8")).trim(), "0.2.1");

  // Stopped between removing `current` and making it again, as only Windows can be.
  await pointVersion(paths, "0.2.0", "previous");
  await rm(join(host.root, "current"));
  assert.equal(await rollBack({ ...host.target, appRoot: old }), undefined);
  assert.equal(await readlink(join(host.root, "current")), join(host.root, "versions", "0.2.0"));
  assert.equal(existsSync(join(host.root, "previous")), false);
});

test("the Windows edition with a window keeps the command beside itself, and its place", async (t) => {
  const host = await windows(t, QUEEN);
  const appRoot = await host.unpacked("0.2.0");
  assert.equal(await writeAppCommand({ ...host.target, appRoot }), undefined);
  const folder = join(host.root, "app");
  await mkdir(folder);
  assert.equal(await writeAppCommand({ ...host.target, appRoot: folder }), undefined);
  await writeFile(join(host.root, QUEEN.app.windows.file), "");
  const command = join(host.root, "bin", "queen.cmd");
  // PATH could not be changed: the next start tries both again.
  const blocked = { ...host.target, appRoot: folder, exec: () => Promise.reject(new Error("blocked")) };
  await assert.rejects(writeAppCommand(blocked), /blocked/);
  assert.equal(existsSync(command), false);
  assert.equal(await writeAppCommand({ ...host.target, appRoot: folder }), command);
  assert.match(
    await readFile(command, "utf8"),
    /^@\(goto\) 2>nul & "%~dp0\.\.\\node\\node\.exe" "%~dp0\.\.\\app\\dist\\agent\\cli\.js"/
  );
  assert.equal(host.scripts.length, 1);
  assert.equal(await writeAppCommand({ ...host.target, appRoot: folder }), undefined);
});

test("the edition with a window keeps its place in whichever folder its owner chose", async (t) => {
  const { nsis } = createRequire(import.meta.url)("../electron-builder.win.cjs");
  assert.equal(SERVER.app.windows.key, `Software\\${nsis.guid}`);
  const setup = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  assert.ok(setup.includes(`!define AGENT_KEY "${QUEEN.app.windows.key}"`));
  assert.ok(setup.includes(`WriteUninstaller "$INSTDIR\\${QUEEN.app.windows.file}"`));
  for (const product of [SERVER, QUEEN]) {
    const host = await windows(t, product);
    const appRoot = await host.unpacked("0.2.0");
    host.system.app = join(host.home, "我的 Apps", "Formicand");
    // Registered, but removed without its uninstaller.
    assert.equal((await setupInstall({ ...host.target, appRoot })).version, "0.2.0");
    await mkdir(host.system.app, { recursive: true });
    await writeFile(join(host.system.app, product.app.windows.file), "");
    await assert.rejects(setupInstall({ ...host.target, appRoot }), (error) =>
      error.message.includes(`已经装了${product.app.label}（${host.system.app}）`)
    );
  }
});

test("a folder's name reaches PowerShell whole, and the tar Windows brings gets none", async (t) => {
  assert.match(pathScript("C:\\Users\\O'Neil\\bin", true), /\$folder = 'C:\\Users\\O''Neil\\bin'/);
  // PowerShell takes the curly quotes for the straight one.
  assert.match(pathScript("C:\\Users\\O’Neil‘\\bin", true), /\$folder = 'C:\\Users\\O’’Neil‘‘\\bin'/);
  assert.doesNotMatch(pathScript("C:\\x", true), /"/);
  const work = await mkdtemp(join(tmpdir(), "formicand 用户-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const folder = join(work, "partial");
  await mkdir(folder);
  await writeFile(join(work, "a.zip"), "packed");
  const exec = async (command, args, options) => {
    assert.equal(command, "D:\\Windows\\System32\\tar.exe");
    assert.deepEqual(args, ["-xf", "package.zip"]);
    assert.deepEqual(options, { cwd: folder });
    assert.equal(await readFile(join(folder, "package.zip"), "utf8"), "packed");
    await writeFile(join(folder, "unpacked"), "");
  };
  await extract(exec, "win32", { SystemRoot: "D:\\Windows" }, join(work, "a.zip"), folder);
  assert.deepEqual(await readdir(folder), ["unpacked"]);
  assert.ok(existsSync(join(work, "a.zip")), "the updater removes it once the version is in place");
});
