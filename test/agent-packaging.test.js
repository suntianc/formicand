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
