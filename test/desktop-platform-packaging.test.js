import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { Data } from "resedit";
import { getFileMatchers } from "app-builder-lib/out/fileMatcher.js";
import { doMergeConfigs } from "app-builder-lib/out/util/config/config.js";
import { join, resolve } from "node:path";
import { extractFile, listPackage } from "@electron/asar";
import { desktopPackagingArgs } from "../scripts/package-desktop.mjs";
import { macPackageIdentity } from "../scripts/mac-package-identity.mjs";
import { windowsIcon } from "../scripts/windows-icon.mjs";
import { archivePackage, archivedPackages } from "../scripts/package-dependencies.mjs";
import packageMacDependencies from "../scripts/mac-package-dependencies.mjs";

const require = createRequire(import.meta.url);
const { APPLICATION_ID, PRODUCT_NAME } = require("../desktop/product-name.cjs");

test("native desktop builds select their target architecture and artifact format", () => {
  const release = macPackageIdentity();
  assert.equal(release.appId, APPLICATION_ID);
  assert.equal(release.appName, PRODUCT_NAME);
  for (const [platform, os, arch, format] of [
    ["darwin", "mac", "arm64", "dmg"],
    ["win32", "win", "x64", "nsis"],
    ["linux", "linux", "x64", "AppImage"]
  ]) {
    const config = require(`../electron-builder.${os}.cjs`);
    assert.equal(config.appId, APPLICATION_ID);
    assert.deepEqual(config[os].target, [{ target: format, arch: [arch] }]);
    assert.equal(config.files.includes("dist/desktop/motion.node"), os === "mac");
    assert.deepEqual(config.extraMetadata.formicandDesktopTarget, { platform, arch });
    const normalized = doMergeConfigs([structuredClone(config)]);
    const matchOptions = {
      defaultSrc: resolve("."),
      globalOutDir: resolve(config.directories.output),
      macroExpander: (pattern) => pattern,
      customBuildOptions: config[os]
    };
    const resources = resolve(config.directories.output, "resources");
    const appRoot = resolve(resources, "app");
    const appFiles = getFileMatchers(normalized, "files", appRoot, matchOptions);
    const filter = appFiles.find((matcher) => matcher.from === resolve(".")).createFilter();
    for (const [suffix, target] of [
      ["", "mac"],
      ["-consent", null],
      ["-consent.sha256", null],
      [".exe", "win"],
      [".exe.sha256", null],
      [".sha256", null],
      [".old", null]
    ]) {
      assert.equal(
        filter(resolve(`dist/src/gui/formicand-computer-use${suffix}`), { isDirectory: () => false }),
        os === target
      );
    }
    for (const name of ["cua-driver.exe", "cua-driver-uia.exe", "unused.exe"]) {
      assert.equal(
        filter(resolve("dist/src/gui/formicand-computer-use-cua", name), { isDirectory: () => false }),
        os === "win" && name !== "unused.exe"
      );
    }
    const extras = getFileMatchers(normalized, "extraResources", resources, matchOptions);
    const motion = extras.find((matcher) => matcher.from === resolve("dist/desktop/packaging"));
    if (os === "win") {
      assert.equal(motion.to, resolve(appRoot, "dist/desktop"));
      const includes = motion.createFilter();
      for (const file of ["motion.node", "motion.sha256"]) {
        assert.equal(
          includes(resolve(motion.from, file), { isDirectory: () => false }),
          file === "motion.node"
        );
      }
    } else assert.equal(motion, undefined);
    const args = desktopPackagingArgs("pack", platform, arch);
    assert.ok(args.includes(`electron-builder.${os}.cjs`));
    assert.ok(args.includes("--dir"));
    assert.deepEqual(
      args.filter((arg) => arg.startsWith("--config.appId=")),
      os === "mac" ? [`--config.appId=${APPLICATION_ID}.test`] : []
    );
    assert.equal(args.includes("--config.mac.extendInfo.CFBundleDisplayName=Formicand Test"), os === "mac");
    assert.ok(!desktopPackagingArgs("dist", platform, arch).includes("--dir"));
    assert.throws(() => desktopPackagingArgs("dist", platform, arch === "arm64" ? "x64" : "arm64"));
  }
  assert.throws(() => desktopPackagingArgs("deploy", "win32", "x64"));
});

test("the Windows application icon contains shell, taskbar and high-DPI sizes", async () => {
  const file = await windowsIcon("web/assets/brand/formicand-icon.png");
  const sizes = Data.IconFile.from(file).icons.map(({ data }) => data.width);
  for (const size of [16, 32, 48, 256]) assert.ok(sizes.includes(size));
});

test(
  "a silent Windows upgrade retries both archives if parallel extraction fails",
  { skip: process.platform !== "win32" },
  async (t) => {
    const tar = join(process.env.SystemRoot, "System32", "tar.exe");
    const options = { windowsHide: true, stdio: "pipe", encoding: "utf8", timeout: 30000 };
    if (!existsSync(tar) || !execFileSync(tar, ["--version"], options).includes("liblzma/"))
      return t.skip("System tar lacks the 7z decoder");
    const { getMakeNsisPath, getNsisPluginsPath } = await import("app-builder-lib/out/toolsets/windows.js");
    const nsis = await getMakeNsisPath();
    const root = await mkdtemp(join(tmpdir(), "formicand 升级 "));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "scripts/windows-nsis"), { recursive: true });
    await writeFile(
      join(root, "scripts/windows-nsis/extract.ps1"),
      'param($Stage)\nSet-Content "$PSScriptRoot/attempted" yes\nSet-Content "$Stage/partial" bad\nexit 7'
    );
    await mkdir(join(root, "resources/app/desktop"), { recursive: true });
    await writeFile(join(root, "resources/app/desktop/main.cjs"), "desktop");
    await writeFile(join(root, "Formicand.exe"), "runtime");
    await writeFile(join(root, "LICENSE.electron.txt"), "probe".repeat(100));
    const pack = (archive, ...files) =>
      execFileSync(tar, ["-cf", archive, "--format", "7zip", ...files], { ...options, cwd: root });
    pack("runtime.7z", "Formicand.exe", "LICENSE.electron.txt");
    pack("resources.7z", "resources");
    execFileSync(
      nsis.path,
      [
        "-V2",
        "-INPUTCHARSET",
        "UTF8",
        "-DPROJECT_DIR=" + resolve("."),
        "-DPLUGINS=" + join(await getNsisPluginsPath(), "x86-unicode"),
        "-DFIXTURE=" + root,
        resolve("test/fixtures/windows-install-recovery.nsi")
      ],
      { ...options, env: { ...process.env, ...nsis.env } }
    );
    // The decoder probe must also work when NSIS unpacks its files under a non-ASCII TEMP.
    execFileSync(join(root, "recovery.exe"), ["/S"], {
      ...options,
      env: { ...process.env, TEMP: root, TMP: root }
    });
    const installed = join(root, "installed");
    assert.equal(await readFile(join(installed, "Formicand.exe"), "utf8"), "runtime");
    assert.equal(await readFile(join(installed, "resources/app/desktop/main.cjs"), "utf8"), "desktop");
    assert.deepEqual((await readdir(installed)).sort(), [
      "Formicand.exe",
      "LICENSE.electron.txt",
      "resources"
    ]);
  }
);

test(
  "Windows extraction waits for both archives and reports a failure in either one",
  { skip: process.platform !== "win32" },
  async (t) => {
    const tar = join(process.env.SystemRoot, "System32", "tar.exe");
    const options = { windowsHide: true, stdio: "pipe", encoding: "utf8" };
    if (!existsSync(tar) || !execFileSync(tar, ["--version"], options).includes("liblzma/"))
      return t.skip("System tar lacks the 7z decoder");
    const root = await mkdtemp(join(tmpdir(), "formicand 解压 "));
    t.after(() => rm(root, { recursive: true, force: true }));
    const script = join(root, "extract.ps1");
    await copyFile("scripts/windows-nsis/extract.ps1", script);
    const files = { runtime: "Formicand.exe", resources: "resources/app/desktop/main.cjs" };
    await mkdir(join(root, "resources/app/desktop"), { recursive: true });
    for (const [part, file] of Object.entries(files)) {
      await writeFile(join(root, file), part);
      execFileSync(tar, ["-cf", part + ".7z", "--format", "7zip", file], { ...options, cwd: root });
    }
    const extract = (stage) =>
      execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Stage", stage],
        options
      );
    const stage = await mkdtemp(join(root, "install "));
    extract(stage);
    assert.deepEqual((await readdir(stage)).sort(), ["Formicand.exe", "resources"]);
    for (const [part, file] of Object.entries(files)) {
      assert.equal(await readFile(join(stage, file), "utf8"), part);
      const archive = join(root, part + ".7z");
      const intact = await readFile(archive);
      await writeFile(archive, "broken");
      const failed = await mkdtemp(join(root, "failed "));
      assert.throws(() => extract(failed), /tar failed/);
      const other = part === "runtime" ? "resources" : "runtime";
      assert.equal(await readFile(join(failed, files[other]), "utf8"), other);
      assert.deepEqual(await readdir(failed), [files[other].split("/")[0]]);
      assert.equal(await readFile(archive, "utf8"), "broken");
      await writeFile(archive, intact);
    }
  }
);

test("Windows dependency archives preserve public exports and can be packaged again", async (t) => {
  const modules = await mkdtemp(join(tmpdir(), "formicand-package-exports-"));
  t.after(() => rm(modules, { recursive: true, force: true }));
  const pkg = join(modules, "example");
  await mkdir(pkg);
  const manifest = {
    name: "example",
    exports: {
      ".": { import: "./index.mjs", require: "./index.cjs" },
      "./feature/*": ["./*.mjs", null],
      "./private": null,
      "./package.json": "./package.json"
    }
  };
  await writeFile(join(pkg, "package.json"), JSON.stringify(manifest));
  await writeFile(join(pkg, "index.mjs"), "export default 42;");
  await writeFile(join(pkg, "index.cjs"), "module.exports = 42;");
  await writeFile(join(pkg, "LICENSE"), "fixture license");
  await archivePackage(modules, "example");
  await archivePackage(modules, "example");
  assert.deepEqual((await readdir(pkg)).sort(), ["LICENSE", "package.asar", "package.json"]);
  const archive = join(pkg, "package.asar");
  assert.deepEqual(JSON.parse(extractFile(archive, "package.json")), manifest);
  assert.equal(extractFile(archive, "index.mjs").toString(), "export default 42;");
  assert.deepEqual(JSON.parse(await readFile(join(pkg, "package.json"), "utf8")).exports, {
    ".": { import: "./package.asar/index.mjs", require: "./package.asar/index.cjs" },
    "./feature/*": ["./package.asar/*.mjs", null],
    "./private": null,
    "./package.json": "./package.json"
  });
});

test("Mac staging keeps real Pi paths, native files and licenses, pruning only SDK sources and declarations before ASAR", async (t) => {
  const appOutDir = await mkdtemp(join(tmpdir(), "formicand-mac-package-"));
  t.after(() => rm(appOutDir, { recursive: true, force: true }));
  const modules = join(appOutDir, "Formicand.app/Contents/Resources/app/node_modules");
  for (const name of [...archivedPackages, "pi"]) {
    const dir = join(modules, name);
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name, exports: "./entry.js" }));
    for (const file of ["entry.js", "entry.d.mts", "src/tool.ts", "src/tool.js", "LICENSE"])
      await writeFile(join(dir, file), name);
  }
  await writeFile(join(modules, "pi", "tool.node"), "native");
  await packageMacDependencies({ appOutDir });
  for (const name of archivedPackages) {
    const dir = join(modules, name);
    const files = listPackage(join(dir, "package.asar")).map((file) => file.replaceAll("\\", "/"));
    assert.equal(files.includes("/src/tool.ts"), !["openai", "zod", "@anthropic-ai/sdk"].includes(name));
    assert.ok(files.includes("/src/tool.js"));
    assert.ok(!files.includes("/entry.d.mts"));
    assert.equal(await readFile(join(dir, "LICENSE"), "utf8"), name);
  }
  assert.equal(await readFile(join(modules, "pi/src/tool.ts"), "utf8"), "pi");
  assert.equal(await readFile(join(modules, "pi/tool.node"), "utf8"), "native");
  assert.equal(existsSync(join(modules, "pi/entry.d.mts")), false);
});
