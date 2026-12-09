import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { agentInfoPlist, AGENT_BUNDLE_ID } from "../scripts/package-agent-mac.mjs";
import { AGENT_PACKAGES, dependencyClosure } from "../scripts/stage-agent.mjs";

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

test("Formicand Agent.app is a menu bar App under Formicand's bundle prefix with a numeric short version", () => {
  const plist = agentInfoPlist("0.1.0-beta.2");
  assert.ok(AGENT_BUNDLE_ID.startsWith("io.github.suntianc.formicand."));
  assert.match(plist, new RegExp(`<key>CFBundleIdentifier</key>\\s*<string>${AGENT_BUNDLE_ID}</string>`));
  assert.match(plist, /<key>CFBundleShortVersionString<\/key>\s*<string>0\.1\.0<\/string>/);
  assert.match(plist, /<key>CFBundleVersion<\/key>\s*<string>0\.1\.0-beta\.2<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>Formicand Agent<\/string>/);
});

test("the Linux packages run the bundled Node from /opt and start the service per user at login", async () => {
  const { debControl, INSTALL_ROOT, LAUNCHER, rpmSpec, SERVICE_UNIT } =
    await import("../scripts/package-agent-linux.mjs");
  assert.equal(INSTALL_ROOT, "/opt/formicand-agent");
  assert.match(
    LAUNCHER,
    /^exec \/opt\/formicand-agent\/node\/bin\/node \/opt\/formicand-agent\/app\/dist\/agent\/cli\.js "\$@"$/m
  );
  assert.match(SERVICE_UNIT, /^ExecStart=\/usr\/bin\/formicand-agent serve$/m);
  assert.match(SERVICE_UNIT, /^WantedBy=default\.target$/m);
  // A prerelease sorts before its release in both package managers.
  const control = debControl({ version: "0.1.0-beta.2", arch: "x64", installedKiB: 10 });
  assert.match(control, /^Version: 0\.1\.0~beta\.2$/m);
  assert.match(control, /^Architecture: amd64$/m);
  const spec = rpmSpec({ version: "0.1.0-beta.2", arch: "arm64", files: ["/opt/formicand-agent"] });
  assert.match(spec, /^Version: 0\.1\.0$/m);
  assert.match(spec, /^Release: 0\.beta\.2$/m);
  assert.match(spec, /^BuildArch: aarch64$/m);
  // The bundled Node is shipped as built: no stripping and no dependencies inferred from it.
  assert.match(spec, /^AutoReqProv: no$/m);
  assert.match(spec, /systemctl --global enable formicand-agent\.service/);
  assert.match(spec, /if \[ "\$1" = 0 \]; then\nif command -v systemctl/);
});

test("the Windows setup program receives every value its script reads", async () => {
  const { setupDefines } = await import("../scripts/package-windows-setup.mjs");
  const script = await readFile("scripts/windows-setup/setup.nsi", "utf8");
  const defines = setupDefines({
    version: "1",
    output: "o",
    formicandSetup: "f",
    agentStage: "s",
    icon: "i"
  }).map((define) => /^-D([A-Z_]+)=/.exec(define)[1]);
  for (const name of new Set([...script.matchAll(/\$\{([A-Z_]+)\}/g)].map((match) => match[1])))
    if (
      !/^(AGENT_NAME|AGENT_KEY|RUN_KEY|MENU_EXE|HOST_MANIFEST|POWERSHELL|STOP_AGENT|LANG_[A-Z]+|SecFormicand|SecAgent|If|IfNot|AndIfNot|OrIfNot|EndIf|Else|Silent|FileExists|SectionIsSelected)$/.test(
        name
      )
    )
      assert.ok(defines.includes(name), name);
  // The tray program's login entry and the installer's are the same value.
  const tray = await readFile("agent/native/windows-menu.cs", "utf8");
  assert.match(tray, /const string RunName = "Formicand Agent";/);
  assert.match(script, /!define AGENT_NAME "Formicand Agent"/);
  assert.match(script, /WriteRegStr HKCU "\$\{RUN_KEY\}" "\$\{AGENT_NAME\}" '"\$\{MENU_EXE\}" --background'/);
});
