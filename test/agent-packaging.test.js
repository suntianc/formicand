import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import { AGENT_APP_NAME, AGENT_BUNDLE_ID, agentInfoPlist } from "../scripts/package-agent-mac.mjs";
import { AGENT_PACKAGES, dependencyClosure } from "../scripts/stage-agent.mjs";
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

test("the packages the service imports are real dependencies and resolve in this checkout's lockfile", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  const real = JSON.parse(await readFile("package-lock.json", "utf8"));
  for (const name of AGENT_PACKAGES) assert.ok(pkg.dependencies[name], name);
  const closure = dependencyClosure(real, AGENT_PACKAGES, (path) => !real.packages[path].optional);
  // The desktop's own packages stay out of the Agent.
  for (const name of ["electron-updater", "pg", "playwright-core"])
    assert.ok(!closure.includes(`node_modules/${name}`), name);
});

test("the Mac App, Formicand Queen, is a menu bar App under Formicand's bundle prefix with a numeric short version", async () => {
  const plist = agentInfoPlist("0.1.0-beta.2");
  assert.ok(AGENT_BUNDLE_ID.startsWith("io.github.suntianc.formicand."));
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
  const { MAC_APP } = await import("../dist/agent/update.js");
  assert.equal(MAC_APP, `${AGENT_APP_NAME}.app`);
});

test("each platform's Agent package is named as the installed service looks for it", async () => {
  const { agentPackageName } = await import("../dist/agent/update.js");
  const { linuxPackageName } = await import("../scripts/package-agent-linux.mjs");
  const { windowsSetupNames } = await import("../scripts/package-windows-setup.mjs");
  assert.equal(linuxPackageName("0.1.0-beta.2", "x64"), agentPackageName("0.1.0-beta.2", "linux", "x64"));
  assert.equal(linuxPackageName("0.1.0-beta.2", "arm64"), agentPackageName("0.1.0-beta.2", "linux", "arm64"));
  assert.equal(windowsSetupNames("0.1.0-beta.2").agent, agentPackageName("0.1.0-beta.2", "win32", "x64"));
  const mac = await readFile("scripts/package-mac.mjs", "utf8");
  assert.ok(mac.includes("release/formicand-agent-${version}-mac-arm64.zip"));
  assert.equal(
    agentPackageName("0.1.0-beta.2", "darwin", "arm64"),
    "formicand-agent-0.1.0-beta.2-mac-arm64.zip"
  );
  // The install script finds and unpacks the same archive.
  const script = await readFile("scripts/agent-install.sh", "utf8");
  assert.ok(script.includes('name="formicand-agent-$version-linux-$arch.tar.gz"'));
});

const windowsOnly = { skip: process.platform !== "win32" };

test("the Windows tray executable carries Queen's actual small and large icons", windowsOnly, async () => {
  const exe = NtExecutable.from(await readFile("dist/agent/native/formicand-agent-menu.exe"));
  const { entries } = NtExecutableResource.from(exe);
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

test("Windows setup replaces the Agent only after extracting a complete archive", windowsOnly, async (t) => {
  const { archiveWindowsAgent } = await import("../scripts/package-windows-setup.mjs");
  const root = await mkdtemp(join(tmpdir(), "queen 安装 "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, "stage");
  const archive = join(root, "agent.zip");
  const destination = join(root, "installed");
  const menu = "app/dist/agent/native/formicand-agent-menu.exe";
  const dependency = "app/node_modules/示例/index.js";
  for (const path of ["app/dist/agent/native", "app/node_modules/示例", "node"])
    await mkdir(join(stage, path), { recursive: true });
  for (const path of [menu, dependency, "app/dist/agent/cli.js", "node/node.exe"])
    await writeFile(join(stage, path), path);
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
      { windowsHide: true, stdio: "pipe" }
    );
  await archiveWindowsAgent(stage, archive);
  install();
  assert.equal(await readFile(join(destination, dependency), "utf8"), dependency);
  await writeFile(join(destination, "app/obsolete"), "old");
  await writeFile(join(stage, dependency), "updated");
  await archiveWindowsAgent(stage, archive);
  install();
  assert.equal(await readFile(join(destination, dependency), "utf8"), "updated");
  assert.ok(!(await readdir(join(destination, "app"))).includes("obsolete"));
  await rm(join(stage, menu));
  await archiveWindowsAgent(stage, archive);
  assert.throws(install);
  await writeFile(archive, "truncated");
  assert.throws(install);
  assert.equal(await readFile(join(destination, menu), "utf8"), menu);
  assert.equal(await readFile(join(destination, dependency), "utf8"), "updated");
  assert.deepEqual((await readdir(destination)).sort(), ["app", "node"]);

  // A collision on the second directory must roll back the first one too.
  await writeFile(join(stage, menu), "replacement");
  await archiveWindowsAgent(stage, archive);
  await rm(join(destination, "node"), { recursive: true });
  await writeFile(join(destination, "node"), "in the way");
  assert.throws(install);
  assert.equal(await readFile(join(destination, menu), "utf8"), menu);
  assert.equal(await readFile(join(destination, "node"), "utf8"), "in the way");
  assert.deepEqual((await readdir(destination)).sort(), ["app", "node"]);
});

test("the Windows setup program receives every value its script reads", async () => {
  const { setupDefines } = await import("../scripts/package-windows-setup.mjs");
  const script = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  const defines = setupDefines({
    version: "1",
    output: "o",
    formicandSetup: "f",
    agentArchive: "s",
    icon: "i"
  }).map((define) => /^-D([A-Z_]+)=/.exec(define)[1]);
  // Without Formicand's installer the same script builds the Agent's own setup program.
  assert.ok(
    !setupDefines({ version: "1", output: "o", agentArchive: "s", icon: "i" }).some((define) =>
      define.startsWith("-DFORMICAND_SETUP=")
    )
  );
  for (const name of new Set([...script.matchAll(/\$\{([A-Z_]+)\}/g)].map((match) => match[1])))
    if (!/^(AGENT_NAME|AGENT_KEY|RUN_KEY|MENU_EXE|HOST_MANIFEST|POWERSHELL|LANG_[A-Z]+)$/.test(name))
      assert.ok(defines.includes(name), name);
  // The tray program's login entry and the installer's are the same value.
  const tray = await readFile("agent/native/windows-menu.cs", "utf8");
  assert.match(tray, /const string RunName = "Formicand Agent";/);
  assert.match(script, /!define AGENT_NAME "Formicand Agent"/);
  assert.match(script, /WriteRegStr HKCU "\$\{RUN_KEY\}" "\$\{AGENT_NAME\}" '"\$\{MENU_EXE\}" --background'/);
});
