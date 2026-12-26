import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { localProgramEnvironment } from "../dist/src/local-agents/environment.js";
import {
  claudeLauncherTarget,
  commonCliDirectories,
  createProgramLocator
} from "../dist/src/platform/local-program-executable.js";
import { appServerArgs } from "../dist/src/local-agents/codex/launch.js";
import {
  antigravityHookCommand,
  antigravityShell,
  localProgramCommand
} from "../dist/src/platform/local-program-command.js";
import { loginTerminal } from "../dist/src/platform/local-program-login.js";
import { dependencyClosure, unusedDependencyFile } from "../scripts/stage-app.mjs";
import { fakePrograms } from "./fixtures/local-programs.mjs";

const require = createRequire(import.meta.url);

test("probe and login environments preserve HOME but drop launcher, session and credential variables", async (t) => {
  const f = await fakePrograms(t);
  const clean = localProgramEnvironment({
    ...f.env,
    ANTHROPIC_AUTH_TOKEN: "private",
    FORMICAND_API_KEY: "private",
    PI_OTHER: "private",
    OTHER_KEY: "private",
    LANG: "ja_JP.UTF-8",
    CODEX_HOME: join(f.home, "own")
  });
  assert.equal(clean.HOME, f.home);
  assert.equal(clean.USERPROFILE, f.home);
  assert.equal(clean.PATH, f.env.PATH);
  assert.equal(clean.CODEX_HOME, join(f.home, "own"));
  assert.equal(clean.LANG, "ja_JP.UTF-8");
  assert.doesNotMatch(
    JSON.stringify(clean),
    /private|parent|ENTRYPOINT|ELECTRON_RUN|FORMICAND_|PI_|API_KEY|CLAUDECODE|NODE_OPTIONS/
  );
});

test("an explicitly selected executable overrides PATH and missing overrides never silently switch installations", async (t) => {
  const f = await fakePrograms(t);
  const signal = AbortSignal.timeout(3000);
  const { locate } = createProgramLocator(f.env, signal);
  const other = await f.install("codex", join(f.home, "own bin"));
  assert.equal((await locate("codex", undefined, signal)).executablePath, f.settings.codex.executablePath);
  const picked = await locate("codex", other, signal);
  assert.equal(picked.executablePath, other);
  assert.equal(picked.env.PATH.split(delimiter)[0], join(f.home, "own bin"));
  assert.equal(await locate("codex", join(f.home, "missing", "codex"), signal), undefined);
  assert.equal(await locate("codex", f.bin, signal), undefined);
  assert.deepEqual(await f.calls(), []);
});

if (process.platform !== "win32") {
  test("PATH lookup ignores directories with the same name as a CLI", async (t) => {
    const f = await fakePrograms(t);
    const first = join(f.home, "first");
    await mkdir(join(first, "codex"), { recursive: true });
    const signal = AbortSignal.timeout(4000);
    const { locate } = createProgramLocator({ ...f.env, PATH: first + delimiter + f.env.PATH }, signal);
    assert.equal((await locate("codex", undefined, signal))?.executablePath, f.settings.codex.executablePath);
  });

  test("a program selected by absolute path can use the interpreter from a login shell", async (t) => {
    const f = await fakePrograms(t);
    const bin = join(f.home, "login bin");
    await mkdir(bin);
    await symlink(process.execPath, join(bin, "fixture-node"));
    const file = f.settings.codex.executablePath;
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace("/usr/bin/env node", "/usr/bin/env fixture-node")
    );
    f.env.PATH = "/usr/bin:/bin";
    f.env.SHELL = join(f.home, "shell");
    await writeFile(f.env.SHELL, '#!/bin/sh\nexport PATH="$HOME/login bin:/usr/bin"\neval "$4"\n', {
      mode: 0o755
    });
    const { client, ready } = f.service(["codex"]);
    client.status();
    assert.equal((await ready("codex")).status, "ready");
  });

  test("a minimal Dock PATH is augmented by a single login shell, without importing its banner or variables", async (t) => {
    const f = await fakePrograms(t);
    const shell = join(f.home, "shell");
    const shellCalls = join(f.home, "shell.log");
    await writeFile(
      shell,
      '#!/bin/sh\necho shell >> "$HOME/shell.log"\necho "startup banner"\nexport PATH="$HOME/fake bin:/usr/bin"\nexport FORMICAND_API_KEY=private\neval "$4"\n',
      { mode: 0o755 }
    );
    const signal = AbortSignal.timeout(5000);
    const { locate } = createProgramLocator({ ...f.env, SHELL: shell, PATH: "/usr/bin:/bin:." }, signal);
    const found = await Promise.all(
      ["claude", "codex", "antigravity"].map((program) => locate(program, undefined, signal))
    );
    assert.equal(await readFile(shellCalls, "utf8"), "shell\n");
    for (const item of found) {
      assert.ok(item.executablePath.startsWith(f.bin + "/"));
      assert.equal(item.env.HOME, f.home);
      assert.equal(item.env.FORMICAND_API_KEY, undefined);
      assert.doesNotMatch(item.env.PATH, /banner|:\./);
    }
  });

  test("noninteractive login and user installation directories cover shells that reject interactive startup", async (t) => {
    const f = await fakePrograms(t);
    const shell = join(f.home, "shell");
    await writeFile(
      shell,
      '#!/bin/sh\n[ "$1" = "-i" ] && exit 1\nexport PATH="$HOME/fake bin:/usr/bin"\neval "$3"\n',
      { mode: 0o755 }
    );
    const signal = AbortSignal.timeout(5000);
    const env = { ...f.env, PATH: "", SHELL: shell };
    assert.equal(
      (await createProgramLocator(env, signal).locate("antigravity", undefined, signal)).executablePath,
      f.settings.antigravity.executablePath
    );
    const common = await f.install("claude", join(f.home, ".local", "bin"));
    const { locate } = createProgramLocator({ ...env, SHELL: "/bin/false" }, signal);
    assert.equal((await locate("claude", undefined, signal)).executablePath, common);
  });
}

test("typical standalone, npm, Homebrew, WinGet and Linux user installation directories are considered", () => {
  const win = commonCliDirectories(
    { LOCALAPPDATA: "C:\\Local", APPDATA: "C:\\Roaming", USERPROFILE: "C:\\User" },
    "win32"
  );
  assert.ok(win.includes("C:\\Roaming\\npm"));
  assert.ok(win.includes("C:\\Local\\Microsoft\\WinGet\\Links"));
  assert.ok(win.includes("C:\\User\\.local\\bin"));
  assert.ok(commonCliDirectories({ HOME: "/home/user" }, "darwin").includes("/opt/homebrew/bin"));
  assert.ok(commonCliDirectories({ HOME: "/home/user" }, "linux").includes(join("/home/user", ".local/bin")));
});

test("Windows npm wrappers accept fixed switches with a space in the executable path and reject shell input", () => {
  const path = "C:\\Program Files\\npm\\codex.cmd";
  const launch = localProgramCommand(path, ["app-server"], {}, "win32");
  assert.equal(launch.batch, true);
  const server = localProgramCommand(path, appServerArgs(), {}, "win32");
  assert.ok(
    server.args
      .at(-1)
      .includes("app-server -c thread_unload_delay_secs=0 -c notify=[] -c features.hooks=false")
  );
  assert.equal(launch.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(launch.args.at(-1), '""' + path + '" app-server"');
  assert.equal(localProgramCommand("C:\\apps\\codex.exe", ["login"], {}, "win32").batch, false);
  assert.throws(() => localProgramCommand(path, ["login & echo evil"], {}, "win32"));
  assert.throws(() => localProgramCommand("C:\\%PATH%\\agy.cmd", ["acp"], {}, "win32"));
});

test("Windows agy wrappers quote private profile paths without interpreting expansions", () => {
  const file = "C:\\Program Files\\agy.cmd";
  const dir = "D:\\Temp folder\\x & y!";
  const args = [
    "acp",
    "--gemini-dir",
    dir,
    "--app-data-dir",
    "antigravity-cli",
    "--log-file",
    dir + "\\agy.log",
    "--include-default-customizations=false"
  ];
  const command = localProgramCommand(file, args, {}, "win32");
  assert.equal(command.batch, true);
  assert.ok(command.args.includes("/v:off"));
  assert.ok(command.args.at(-1).includes('--gemini-dir "' + dir + '"'));
  assert.ok(command.args.at(-1).includes('--log-file "' + dir + '\\agy.log"'));
  const usage = localProgramCommand(
    file,
    ["--log-file", dir + "\\usage.log", "usage", "--json"],
    {},
    "win32"
  );
  assert.ok(usage.args.at(-1).includes('--log-file "' + dir + '\\usage.log" usage --json'));
  for (const path of ["..\\bad", "C:\\%TEMP%", 'C:\\quote"', "C:\\line\nnext"])
    assert.throws(() => localProgramCommand(file, ["acp", "--gemini-dir", path], {}, "win32"));
});

test("macOS, Windows and Linux launch only the fixed sign-in commands, keeping the executable path out of script text", async (t) => {
  const f = await fakePrograms(t);
  const terminal = join(f.bin, process.platform === "win32" ? "gnome-terminal.exe" : "gnome-terminal");
  await writeFile(terminal, "", { mode: 0o755 });
  for (const [program, args] of [
    ["claude", ["auth", "login"]],
    ["codex", ["login"]],
    ["antigravity", ["acp", "--login"]]
  ]) {
    const path = join(f.home, "bin ' $test; echo injected", program === "antigravity" ? "agy" : program);
    const mac = await loginTerminal(program, path, f.env, "darwin");
    t.after(() => rm(mac.directory, { recursive: true, force: true }));
    // AppleScript control of Terminal needs a grant the packaged app does not have.
    assert.equal(mac.file, "/usr/bin/open");
    assert.deepEqual(mac.args.slice(0, -1), ["-a", "Terminal"]);
    const script = mac.args.at(-1);
    assert.equal(dirname(script), mac.directory);
    assert.ok(script.endsWith(".command"));
    if (process.platform !== "win32") {
      assert.equal((await stat(script)).mode & 0o777, 0o700);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n');
      await chmod(path, 0o755);
      const { stdout } = await promisify(execFile)(script, [], { cwd: f.home });
      assert.deepEqual(stdout.trimEnd().split("\n"), [path, ...args]);
      assert.equal(existsSync(mac.directory), false);
    }
    const win = await loginTerminal(program, path, f.env, "win32");
    assert.equal(win.env.LOCAL_PROGRAM_PATH, path);
    assert.match(win.args.at(-1), /Start-Process.*\$env:LOCAL_PROGRAM_PATH/);
    assert.doesNotMatch(win.args.at(-1), /injected/);
    assert.ok(win.args.at(-1).endsWith("'" + args.join(" ") + "'"));
    const linux = await loginTerminal(program, path, { PATH: f.bin }, "linux");
    assert.equal(linux.file, terminal);
    assert.deepEqual(linux.args, ["--", path, ...args]);
  }
  await assert.rejects(loginTerminal("codex", "codex", { PATH: "" }, "linux"), /未找到可用终端/);
});

/** The platform packages the installed SDK asks for, so an upgrade that adds one is noticed. */
function claudePlatformPackages(sdk) {
  const { optionalDependencies } = require("../node_modules/" + sdk + "/package.json");
  return Object.keys(optionalDependencies).filter((name) => name.startsWith(sdk + "-"));
}

test("the lock and installed dependency tree include both JS SDKs but no platform-specific Claude binary", async () => {
  const pkg = require("../package.json");
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const roots = [sdk, "@agentclientprotocol/sdk"];
  const packages = dependencyClosure(lock, roots);
  for (const name of roots) {
    const entry = lock.packages["node_modules/" + name];
    assert.match(pkg.dependencies[name], /^\d+\.\d+\.\d+$/);
    assert.equal(entry.version, pkg.dependencies[name]);
    assert.ok(packages.includes("node_modules/" + name));
    assert.ok(existsSync(resolve("node_modules", name, "package.json")));
  }
  const platformPackages = claudePlatformPackages(sdk);
  assert.ok(platformPackages.length > 0);
  // npm 11 refuses a lock that declares them without recording an install.
  assert.equal(lock.packages["node_modules/" + sdk].optionalDependencies, undefined);
  assert.deepEqual(
    Object.keys(lock.packages).filter((path) => path.includes("node_modules/" + sdk + "-")),
    []
  );
  for (const name of platformPackages) {
    assert.equal(pkg.overrides[sdk][name], "<0.0.0-0");
    assert.equal(existsSync(resolve("node_modules", name)), false);
  }
});

test("electron-builder's actual dependency filter and server staging both exclude stale top-level and nested Claude binaries", () => {
  const { getNodeModuleFileMatcher } = require("app-builder-lib/out/fileMatcher.js");
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const optional = claudePlatformPackages(sdk);
  for (const platform of ["mac", "win", "linux"]) {
    const config = require("../electron-builder." + platform + ".cjs");
    const dir = resolve(".");
    const matcher = getNodeModuleFileMatcher(dir, dir, (value) => value, config[platform], {
      config,
      debugLogger: { isEnabled: false }
    });
    const filter = matcher.createFilter();
    for (const prefix of ["node_modules/", "node_modules/" + sdk + "/node_modules/"]) {
      for (const name of optional) {
        const path = prefix + name + "/bin/claude";
        assert.equal(unusedDependencyFile(path), true, path);
        assert.equal(filter(join(dir, path), { isDirectory: () => false }), false, platform + " " + path);
      }
    }
    for (const path of [
      "node_modules/" + sdk + "/sdk.mjs",
      "node_modules/" + sdk + "/README.md",
      "node_modules/@agentclientprotocol/sdk/dist/acp.js",
      "node_modules/@ff-labs/fff-node/index.js"
    ]) {
      assert.equal(unusedDependencyFile(path), false, path);
      assert.equal(filter(join(dir, path), { isDirectory: () => false }), true, path);
    }
  }
});

test("Windows Claude shims resolve native pnpm and Node package targets without a command shell", () => {
  const shim = "C:\\bin\\claude.cmd";
  assert.equal(
    claudeLauncherTarget(
      shim,
      '@"%~dp0\\..\\global\\v11\\hash\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n'
    ),
    "C:\\global\\v11\\hash\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"
  );
  assert.equal(
    claudeLauncherTarget(shim, '"%_prog%"  "%dp0%\\node_modules\\tool\\bin.js" %*'),
    "C:\\bin\\node_modules\\tool\\bin.js"
  );
  assert.equal(
    claudeLauncherTarget(shim, 'node "%~dp0\\..\\global\\v11\\node_modules\\tool\\cli.mjs" %*'),
    "C:\\global\\v11\\node_modules\\tool\\cli.mjs"
  );
  assert.equal(claudeLauncherTarget(shim, '@"%~dp0\\..\\different.exe" %*'), undefined);
});

for (const runtime of ["node", "desktop"])
  test(
    "Antigravity relays a real hook with quoted paths and an empty PATH via " + runtime,
    { skip: runtime === "desktop" && !existsSync(resolve("node_modules/electron/path.txt")) },
    async (t) => {
      const { execFile } = await import("node:child_process");
      const { createServer } = await import("node:http");
      const { once } = await import("node:events");
      const { backendExecutable } = require("../desktop/backend-executable.cjs");
      const f = await fakePrograms(t);
      const folder = join(
        f.home,
        process.platform === "win32" ? "App's tools & data" : 'App\'s tools & "data" $PATH'
      );
      await mkdir(folder);
      const script = join(folder, "hook client.mjs");
      const settings = join(folder, "hook pipe.json");
      await writeFile(script, await readFile(resolve("dist/src/local-agents/antigravity/hook-client.js")));
      const received = [];
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        received.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        res.end(JSON.stringify({ decision: "allow" }));
      });
      server.listen(0, "127.0.0.1");
      t.after(() => new Promise((resolve) => server.close(resolve)));
      await once(server, "listening");
      const auth = "Bearer fake-hook-token";
      await writeFile(settings, JSON.stringify({ port: server.address().port, authorization: auth }));
      const interpreter = runtime === "node" ? process.execPath : backendExecutable(require("electron"));
      const cmd = antigravityHookCommand(interpreter, script, settings);
      assert.doesNotMatch(cmd, /fake-hook-token/);
      const win = process.platform === "win32";
      const body = {
        hookEventName: "PreToolUse",
        cwd: folder,
        toolCall: { id: "abc", name: "read_file", args: { Path: "guide.txt" } }
      };
      const run = () =>
        new Promise((resolve, reject) => {
          const child = execFile(
            win ? process.env.ComSpec : "/bin/sh",
            win ? ["/d", "/s", "/c", '"' + cmd + '"'] : ["-c", cmd],
            {
              env: { ...localProgramEnvironment(f.env), PATH: "", ELECTRON_RUN_AS_NODE: "" },
              windowsVerbatimArguments: win,
              timeout: 5000,
              encoding: "utf8"
            },
            (err, stdout) => (err ? reject(err) : resolve(stdout))
          );
          child.stdin.on("error", reject);
          child.stdin.end(JSON.stringify({ ...body, lastUserInput: "Must stay out of the relay" }));
        });
      const times = [];
      for (let i = 0; i < 6; i++) {
        const start = performance.now();
        assert.deepEqual(JSON.parse(await run()), { decision: "allow" });
        times.push(Math.round(performance.now() - start));
        assert.deepEqual(received[i], { path: "/pre-tool-use", auth, body });
      }
      t.diagnostic(runtime + " hook round trips, ms: " + times.join(", "));
      await writeFile(settings, "{}");
      assert.equal(JSON.parse(await run()).decision, "deny");
    }
  );

test("Antigravity quotes cmd.exe paths and fails closed for expansions and invalid quotes", async () => {
  const exe = "C:\\Program Files\\App's & Copy\\App.exe";
  const worker = "C:\\App\\bin & lib\\hook.js";
  const state = "D:\\Temp Folder\\state.json";
  const command = antigravityHookCommand(exe, worker, state, "win32");
  assert.ok(command.startsWith('set "ELECTRON_RUN_AS_NODE=1"'));
  for (const path of [exe, worker, state]) assert.ok(command.includes('"' + path + '"'));
  for (const path of ['C:\\App" & run.exe', "C:\\%TEMP%\\app.exe", "C:\\App\r\na.exe"])
    assert.throws(() => antigravityHookCommand(path, worker, state, "win32"));
  assert.equal(antigravityShell("Set-Content protected.txt CHANGED", "win32"), "powershell");
  assert.equal(antigravityShell("New-Item ..\\outside -ItemType File", "win32"), "powershell");
  assert.equal(antigravityShell("pwsh -c 'Set-Content protected.txt X'", "darwin"), "powershell");
});
