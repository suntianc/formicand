import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { FileMatcher } from "app-builder-lib/out/fileMatcher.js";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import { UUID } from "builder-util-runtime";
import { windowResources, writeWindowResources } from "../scripts/build-setup-window.mjs";
import { AGENT_APP_NAME, AGENT_BUNDLE_ID, agentInfoPlist } from "../scripts/package-agent-mac.mjs";
import { AGENT_PACKAGES } from "../scripts/stage-agent.mjs";
import { dependencyClosure, unusedDependencyFile } from "../scripts/stage-app.mjs";
import { windowsIcon } from "../scripts/windows-icon.mjs";

const lock = {
  packages: {
    "": { dependencies: { a: "1", unused: "1" } },
    "node_modules/a": { dependencies: { b: "2", c: "1" }, optionalDependencies: { "native-other-os": "1" } },
    // a needs b@2, nested under it; the top-level b@1 belongs to someone else.
    "node_modules/a/node_modules/b": { dependencies: { c: "1" } },
    "node_modules/b": {},
    "node_modules/c": {
      peerDependencies: { d: "1", e: "1" },
      peerDependenciesMeta: { e: { optional: true } }
    },
    "node_modules/d": {},
    "node_modules/native-other-os": {},
    "node_modules/unused": {}
  }
};

test("the staged service gets exactly the packages its imports reach, resolved as Node would", () => {
  const onDisk = (path) => path !== "node_modules/native-other-os";
  assert.deepEqual(dependencyClosure(lock, ["a"], onDisk), [
    "node_modules/a",
    "node_modules/a/node_modules/b",
    "node_modules/c",
    "node_modules/d"
  ]);
  assert.throws(() => dependencyClosure(lock, ["missing"]), /找不到 missing/);
  assert.throws(
    () => dependencyClosure({ packages: { ...lock.packages, "node_modules/d": undefined } }, ["c"]),
    /找不到 d（被 node_modules\/c 依赖）/
  );
});

test("the desktop, Queen and the server edition leave out the same dependency files and keep what runs", () => {
  const { files } = createRequire(import.meta.url)("../electron-builder.base.cjs");
  // electron-builder collects dependencies itself and applies only the exclusions to them.
  const patterns = ["**/*", ...files.filter((pattern) => pattern.startsWith("!"))];
  const desktop = new FileMatcher(resolve("."), resolve("."), (pattern) => pattern, patterns).createFilter();
  const pi = "node_modules/@earendil-works/pi-coding-agent";
  const cases = {
    "node_modules/zod/src/v4/core/index.ts": false,
    "node_modules/ajv/lib/compile/index.ts": false,
    "node_modules/undici/docs/docs/api/Client.md": false,
    [`${pi}/node_modules/undici/docs/docs/api/Client.md`]: false,
    [`${pi}/examples/sdk/01-minimal.ts`]: false,
    [`${pi}/docs/images/exy.png`]: false,
    "node_modules/qs/test/parse.js": false,
    "node_modules/qs/CHANGELOG.md": false,
    "node_modules/highlight.js/styles/github.css": false,
    "node_modules/playwright-core/lib/vite/traceViewer/index.html": false,
    "node_modules/@imagemagick/magick-wasm/dist/x64/magick.wasm": false,
    "node_modules/@yuuang/ffi-rs-win32-ia32-msvc/ffi-rs.win32-ia32-msvc.node": false,
    "node_modules/saxes/saxes.js": true,
    // Pi tells its Agents to read these.
    [`${pi}/docs/extensions.md`]: true,
    [`${pi}/README.md`]: true,
    "node_modules/pngjs/LICENSE": true,
    "node_modules/highlight.js/lib/core.js": true,
    "node_modules/playwright-core/lib/coreBundle.js": true,
    "node_modules/@hyzyla/pdfium/dist/pdfium.wasm": true,
    "node_modules/@yuuang/ffi-rs-win32-x64-msvc/ffi-rs.win32-x64-msvc.node": true
  };
  for (const [path, kept] of Object.entries(cases)) {
    assert.equal(!unusedDependencyFile(path), kept, path);
    assert.equal(desktop(resolve(path), { isDirectory: () => false }), kept, path);
  }
});

test("the packages the service imports are real dependencies and resolve in this checkout's lockfile", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  const real = JSON.parse(await readFile("package-lock.json", "utf8"));
  for (const name of AGENT_PACKAGES) assert.ok(pkg.dependencies[name], name);
  const closure = dependencyClosure(real, AGENT_PACKAGES, (path) => !real.packages[path].optional);
  for (const name of [
    "playwright-core",
    "@hyzyla/pdfium",
    "@imagemagick/magick-wasm",
    "office-oxide-wasm",
    "yauzl",
    "tar",
    "saxes",
    "rtf-to-text"
  ])
    assert.ok(closure.includes(`node_modules/${name}`), name);
  // The desktop's own packages stay out of the Agent.
  for (const name of ["electron-updater", "pg"]) assert.ok(!closure.includes(`node_modules/${name}`), name);
});

test("the Mac App, Formicand Queen, is a menu bar App under Formicand's bundle prefix with a numeric short version", async () => {
  const plist = agentInfoPlist("0.1.0-beta.2");
  assert.equal(AGENT_BUNDLE_ID, "io.github.suntianc.formicand.agent");
  assert.match(plist, new RegExp(`<key>CFBundleIdentifier</key>\\s*<string>${AGENT_BUNDLE_ID}</string>`));
  assert.match(plist, /<key>CFBundleShortVersionString<\/key>\s*<string>0\.1\.0<\/string>/);
  assert.match(plist, /<key>CFBundleVersion<\/key>\s*<string>0\.1\.0-beta\.2<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
  // The program inside keeps its name; Finder shows Formicand Queen in every language.
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>Formicand Agent<\/string>/);
  assert.match(plist, /<key>CFBundleName<\/key>\s*<string>Formicand Queen<\/string>/);
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Formicand Queen<\/string>/);
  assert.doesNotMatch(plist, /LSHasLocalizedDisplayName/);
  // An installed App updates from an archive holding the App by this name.
  const { MAC_APP } = await import("../dist/src/kit/install/updater.js");
  assert.equal(MAC_APP, `${AGENT_APP_NAME}.app`);
});

test("Queen test builds use a separate macOS identity but keep the executable and icon", () => {
  const plist = agentInfoPlist("0.1.0-beta.2", { testBuild: true });
  assert.match(
    plist,
    /<key>CFBundleIdentifier<\/key>\s*<string>io\.github\.suntianc\.formicand\.agent\.test<\/string>/
  );
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Formicand Queen Test<\/string>/);
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>Formicand Agent<\/string>/);
  assert.match(plist, /<key>CFBundleIconFile<\/key>\s*<string>formicand-agent\.icns<\/string>/);
});

test("each platform's Agent package is named as the installed service looks for it", async () => {
  const { updatePackage } = await import("../dist/src/kit/install/updater.js");
  const { windowsSetupNames } = await import("../scripts/package-windows-setup.mjs");
  const { QUEEN } = await import("../dist/agent/product.js");
  const updates = (...install) => {
    const [kind, platform, arch] = install;
    return updatePackage(kind, QUEEN, "0.1.0-beta.2", platform, arch);
  };
  assert.equal(windowsSetupNames("0.1.0-beta.2").agent, updates("windows", "win32", "x64"));
  const mac = await readFile("scripts/package-mac.mjs", "utf8");
  assert.ok(mac.includes("release/formicand-agent-${version}-mac-arm64.zip"));
  assert.equal(updates("mac", "darwin", "arm64"), "formicand-agent-0.1.0-beta.2-mac-arm64.zip");
});

const windowsOnly = { skip: process.platform !== "win32" };

test("Queen only reports a busy installation if a final scan finds survivors", windowsOnly, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queen-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Simulate the process table, never stop real processes or wait for the retry delay.
  const probe = [
    "$ErrorActionPreference = 'Stop'",
    "$global:attempts = 0",
    "function Start-Sleep {}",
    "function Stop-Process { $global:attempts++ }",
    "function Get-CimInstance {",
    "  if ($env:SCENARIO -eq 'error') { throw 'CIM unavailable' }",
    "  if ($env:SCENARIO -eq 'last' -and $global:attempts -eq 40) { return }",
    "  [pscustomobject]@{ ExecutablePath = $env:TARGET + '\\node\\node.exe'; ProcessId = 42 }",
    "}",
    "& .\\scripts\\windows-setup\\install-agent.ps1 -StopOnly -Destination $env:TARGET",
    "exit $LASTEXITCODE"
  ].join("\n");
  const stop = (scenario) =>
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", probe],
      {
        windowsHide: true,
        stdio: "pipe",
        env: { ...process.env, TARGET: root, SCENARIO: scenario }
      }
    );
  stop("last");
  assert.throws(() => stop("busy"), { status: 11 });
  assert.throws(() => stop("error"), { status: 1 });
});

test("the Windows tray executable carries Queen's name and actual icons", windowsOnly, async () => {
  const exe = NtExecutable.from(await readFile("dist/agent/native/formicand-agent-menu.exe"));
  const { entries } = NtExecutableResource.from(exe);
  const [version] = Resource.VersionInfo.fromEntries(entries);
  const [language] = version.getAllLanguagesForStringValues();
  assert.equal(version.getStringValues(language).FileDescription, "Queen");
  const [group] = Resource.IconGroupEntry.fromEntries(entries);
  assert.ok(group, "ExtractAssociatedIcon needs a compiled icon resource");
  const expected = Data.IconFile.from(await windowsIcon("web/assets/brand/queen-icon.png"));
  for (const size of [16, 32, 48]) {
    const icon = group.icons.find((item) => item.width === size);
    assert.ok(icon, `missing ${size}px icon`);
    const resource = entries.find((item) => item.type === 3 && item.id === icon.iconID);
    assert.deepEqual(resource.bin, expected.icons.find(({ data }) => data.width === size).data.bin);
  }
});

async function windowsSetup(t) {
  const { archiveWindowsAgent } = await import("../scripts/package-windows-setup.mjs");
  // Setup passes the full path of the installation, never a short one such as RUNNER~1.
  const root = await mkdtemp(join(await realpath(tmpdir()), "queen 安装 "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, "stage");
  const archive = join(root, "agent.zip");
  const destination = join(root, "installed");
  const menu = "app/dist/agent/native/formicand-agent-menu.exe";
  // A name that the system tar can write on both English and Chinese Windows.
  const dependency = "app/node_modules/é/index.js";
  const driver = "app/dist/src/gui/driver.exe";
  const cli = "app/dist/agent/cli.js";
  const node = "node/node.exe";
  const files = [cli, node, dependency, menu, driver];
  for (const path of files) {
    await mkdir(join(stage, path, ".."), { recursive: true });
    await writeFile(join(stage, path), path);
  }
  const install = () =>
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        resolve("scripts/windows-setup/install-agent.ps1"),
        "-Destination",
        destination,
        "-Archive",
        archive
      ],
      // As in the setup program: PowerShell 7's module path hides cmdlets of Windows PowerShell.
      { windowsHide: true, stdio: "pipe", env: { ...process.env, PSModulePath: undefined } }
    );
  const pack = () => archiveWindowsAgent(stage, archive);
  return { stage, destination, archive, menu, dependency, cli, node, driver, files, pack, install };
}

test(
  "Windows upgrades reuse each unchanged component across builds and repair local damage",
  windowsOnly,
  async (t) => {
    const { stage, destination, archive, menu, dependency, cli, node, driver, files, pack, install } =
      await windowsSetup(t);
    const ids = () =>
      Promise.all(files.map(async (file) => (await stat(join(destination, file), { bigint: true })).ino));
    const changed = async (before) => {
      const after = await ids();
      return files.filter((_, index) => before[index] !== after[index]);
    };
    await writeFile(join(stage, dependency), "A".repeat(65536));
    await pack();
    assert.ok((await stat(archive)).size < 16384, "the ZIP must be compressed before NSIS packages it");
    // A legacy install has no record of the old component hashes.
    await mkdir(join(destination, "app"), { recursive: true });
    await writeFile(join(destination, "app/old.js"), "legacy");
    install();
    assert.ok(!(await readdir(join(destination, "app"))).includes("old.js"));
    let before = await ids();
    await utimes(join(stage, dependency), new Date(2020, 1, 1), new Date(2020, 1, 1));
    await writeFile(join(stage, cli), "new code");
    await pack();
    install();
    assert.deepEqual(await changed(before), [cli]);
    before = await ids();
    await writeFile(join(stage, menu), "new tray");
    await writeFile(join(stage, node), "new runtime");
    await pack();
    install();
    assert.deepEqual(await changed(before), [node, menu]);
    before = await ids();
    await writeFile(join(stage, dependency), "B".repeat(65536));
    await pack();
    install();
    assert.deepEqual(await changed(before), [dependency]);
    assert.equal(await readFile(join(destination, dependency), "utf8"), "B".repeat(65536));
    before = await ids();
    await rm(join(destination, driver));
    await writeFile(join(destination, dependency), "damaged");
    install();
    assert.deepEqual(await changed(before), [dependency, driver]);
    assert.equal(await readFile(join(destination, driver), "utf8"), driver);
    before = await ids();
    install();
    assert.deepEqual(await changed(before), []);
    await writeFile(join(destination, "app/.windows-components.json"), "{broken");
    install();
    assert.deepEqual(await changed(before), files);
  }
);

test("Windows setup replaces the Agent only after extracting a complete archive", windowsOnly, async (t) => {
  const { stage, destination, archive, menu, dependency, cli, pack, install } = await windowsSetup(t);
  await pack();
  install();
  assert.equal(await readFile(join(destination, dependency), "utf8"), dependency);
  await writeFile(join(destination, "app/obsolete"), "old");
  await writeFile(join(stage, dependency), "updated");
  await pack();
  install();
  assert.equal(await readFile(join(destination, dependency), "utf8"), "updated");
  assert.ok(!(await readdir(join(destination, "app"))).includes("obsolete"));
  await rm(join(stage, menu));
  await pack();
  assert.throws(install);
  await writeFile(archive, "truncated");
  assert.throws(install);
  assert.equal(await readFile(join(destination, menu), "utf8"), menu);
  assert.equal(await readFile(join(destination, dependency), "utf8"), "updated");
  assert.deepEqual((await readdir(destination)).sort(), ["app", "node"]);

  // A collision on the second directory must roll back the first one too.
  await writeFile(join(stage, cli), "replacement");
  await writeFile(join(stage, menu), "replacement");
  await pack();
  await rm(join(destination, "node"), { recursive: true });
  await writeFile(join(destination, "node"), "in the way");
  assert.throws(install);
  assert.equal(await readFile(join(destination, menu), "utf8"), menu);
  assert.equal(await readFile(join(destination, cli), "utf8"), cli);
  assert.equal(await readFile(join(destination, dependency), "utf8"), "updated");
  assert.equal(await readFile(join(destination, "node"), "utf8"), "in the way");
  assert.deepEqual((await readdir(destination)).sort(), ["app", "node"]);
});

test("the Windows setup program receives every value its script reads", async () => {
  const { setupDefines } = await import("../scripts/package-windows-setup.mjs");
  const script = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  const shared = {
    version: "1",
    output: "o",
    agentArchive: "s",
    icon: "formicand.ico",
    agentIcon: "queen.ico",
    window: "window.exe",
    windowProducts: "--queen=1,1"
  };
  const choice = setupDefines({ ...shared, formicandSetup: "f" });
  const agent = setupDefines(shared);
  assert.ok(choice.includes("-DICON=formicand.ico"));
  assert.ok(agent.includes("-DICON=queen.ico"));
  // Both installers write Queen's own uninstaller.
  for (const args of [choice, agent]) assert.ok(args.includes("-DAGENT_ICON=queen.ico"));
  assert.ok(!agent.some((define) => define.startsWith("-DFORMICAND_SETUP=")));
  const defines = choice.map((define) => /^-D([A-Z_]+)=/.exec(define)[1]);
  for (const name of new Set([...script.matchAll(/\$\{([A-Z_]+)\}/g)].map((match) => match[1])))
    if (!/^(AGENT_NAME|AGENT_KEY|RUN_KEY|MENU_EXE|HOST_MANIFEST|POWERSHELL|LANG_[A-Z]+)$/.test(name))
      assert.ok(defines.includes(name), name);
  // The tray program's login entry and the installer's are the same value.
  const tray = await readFile("agent/native/windows-menu.cs", "utf8");
  assert.match(tray, /const string RunName = "Formicand Agent";/);
  assert.match(script, /!define AGENT_NAME "Formicand Agent"/);
  assert.match(script, /WriteRegStr HKCU "\$\{RUN_KEY\}" "\$\{AGENT_NAME\}" '"\$\{MENU_EXE\}" --background'/);
  assert.match(script, /!insertmacro runAgentSetup "-StopOnly"\s+\$\{If\} \$0 == "11"/);
  // Uninstall forgets the Agent only after its files are gone, so a locked file can be retried.
  assert.match(
    script.slice(script.indexOf('Section "Uninstall"')),
    /!insertmacro removeAgentFiles "\$INSTDIR"[\s\S]*\$\(agentFilesInUse\)[\s\S]*Quit[\s\S]*DeleteRegKey HKCU "\$\{AGENT_KEY\}"/
  );
});

test("the setup window finds installed copies and gets the size of each product", async () => {
  const { windowProducts } = await import("../scripts/package-windows-setup.mjs");
  const config = createRequire(import.meta.url)("../electron-builder.win.cjs");
  // What electron-builder registered the released versions under.
  const namespace = UUID.parse("50e065bc-3134-11e6-9bab-38c9862bdaf3");
  assert.equal(config.nsis.guid, UUID.v5(config.appId, namespace));
  const agent = { installed: 5000 * 1024, archive: 2000 * 1024 };
  const formicand = { installed: 9000 * 1024, setup: 3000 * 1024 };
  assert.equal(windowProducts({ agent }), "--queen=5000,2000");
  assert.equal(
    windowProducts({ agent, formicand }),
    `--formicand=${config.nsis.guid},9000,6000 --queen=5000,2000`
  );
});

test("each setup program puts a product where the window says", async () => {
  const code = await readFile("scripts/windows-setup/window.cs", "utf8");
  const setup = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  const installer = await readFile("scripts/windows-browser-handoff.nsh", "utf8");
  const extraction = await readFile("scripts/windows-nsis/installer.nsh", "utf8");
  // In the setup with both products the window names the place, and the script adds the same folders.
  assert.match(code, /" \/D=" \+ \(alone \? product\.Target : Place\.Around\(product\.Target\)\)/);
  for (const [name, use] of [
    ["Formicand", 'StrCpy $formicandFolder " /D=$INSTDIR\\Formicand"'],
    ["Formicand Agent", 'StrCpy $INSTDIR "$INSTDIR\\Formicand Agent"']
  ]) {
    assert.ok(code.includes(`OwnFolder = "${name}"`), name);
    assert.ok(setup.includes(use), use);
  }
  assert.ok(setup.includes(`formicand-setup.exe" /S$formicandFolder'`));
  // A drive itself is a place too.
  assert.match(setup, /^AllowRootDirInstall true$/m);
  // An update names no folder: it stays in the one that is registered.
  assert.match(
    setup,
    /ReadRegStr \$agentPrevious HKCU "\$\{AGENT_KEY\}" "InstallLocation"\s+\$\{If\} \$INSTDIR == ""/
  );
  // The old files go after the new ones are complete, and before the registry names the new folder,
  // which is where Formicand's uninstaller looks for what it removes.
  assert.match(installer, /StrCpy \$formicandPrevious \$0/);
  const unpack = extraction.slice(extraction.indexOf("!macro decompress"));
  assert.ok(unpack.indexOf("formicandInstalled:") < unpack.indexOf("!insertmacro formicandRemovePrevious"));
  const agent = setup.slice(setup.indexOf('Section "Formicand Agent"'));
  assert.ok(agent.indexOf('"InstallLocation" "$INSTDIR"') < agent.indexOf("Call removePreviousAgent"));
});

test("the setup window, its resources and the setup programs agree on their names", async (t) => {
  const code = await readFile("scripts/windows-setup/window.cs", "utf8");
  const layout = await readFile("scripts/windows-setup/window.xaml", "utf8");
  const setup = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  const installer = await readFile("scripts/windows-browser-handoff.nsh", "utf8");
  for (const [, name] of code.matchAll(/FindName\("(\w+)"\)/g))
    assert.ok(layout.includes(`x:Name="${name}"`), name);
  for (const [, name] of code.matchAll(/FindResource\("(\w+)"\)/g))
    assert.ok(layout.includes(`x:Key="${name}"`), name);
  for (const [, name] of code.matchAll(/"(\w[\w-]*\.(?:png|xaml))"/g)) assert.ok(windowResources[name], name);
  for (const key of ["formicand", "queen"]) {
    assert.ok(code.includes(`Key = "${key}"`) && setup.includes(`$1 == "${key}"`), key);
    assert.ok(windowResources[`${key}-icon.png`], key);
  }
  // A product that did not stop has its own exit code, which the window explains.
  assert.match(code, /const int StillRunning = 11;/);
  for (const script of [setup, installer]) assert.match(script, /SetErrorLevel 11\b/);
  // The window opens before electron-builder takes the lock that the install in the background needs.
  assert.match(installer, /!macro preInit\s+!insertmacro formicandSetupWindow/);

  const output = await mkdtemp(join(tmpdir(), "setup-window-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const compiler = await writeWindowResources(resolve("."), output);
  for (const name of Object.keys(windowResources)) {
    assert.ok(compiler.includes(`/resource:${join(output, name)},${name}`), name);
    const bytes = await readFile(join(output, name));
    if (name.endsWith(".png")) assert.equal(bytes.toString("latin1", 1, 4), "PNG", name);
    if (!name.endsWith(".ttf")) continue;
    const [, face, weight] = /^(\w+)(-\w+\.ttf)$/.exec(name);
    assert.ok(code.includes(`"${face}"`) && code.includes(`"${weight}"`), name);
    assert.equal(bytes.readUInt32BE(0), 0x00010000, name);
    assert.ok(bytes.length < 128 * 1024, `${name} still has characters that the window never shows`);
  }
});
