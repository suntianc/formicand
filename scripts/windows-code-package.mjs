import { createPackage } from "@electron/asar";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const exec = promisify(execFile);
const appPrefix = "resources/app/";
const bootstrap = new Set(["desktop/windows-entry.cjs", "desktop/windows-release-state.cjs"]);

async function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

/** Build a code-only ASAR and bind it to exactly the installed runtime that can run it. */
export async function buildWindowsCodeUpdate({ appOutDir, packager }) {
  const output = dirname(appOutDir);
  const work = await mkdtemp(join(output, ".windows-code-"));
  const tree = join(work, "code");
  const runtime = createHash("sha256");
  const native = [];
  const app = join(appOutDir, appPrefix);
  const { version } = JSON.parse(await readFile(join(app, "package.json"), "utf8"));
  // Reusing installed native code requires identical build inputs. PE timestamps,
  // random temporary PDB paths and Authenticode timestamps vary on clean builders.
  const require = createRequire(import.meta.url);
  const rust = await exec("rustc", ["-vV"], { windowsHide: true });
  const vswhere = join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio/Installer/vswhere.exe");
  const { stdout: toolchain } = await exec(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath"
    ],
    { windowsHide: true }
  );
  const msvc = await readFile(
    join(toolchain.trim(), "VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt"),
    "utf8"
  );
  runtime.update(
    JSON.stringify([
      process.arch,
      process.versions.modules,
      require("node-gyp/package.json").version,
      rust.stdout.trim(),
      msvc.trim()
    ])
  );
  // Include setup behavior which can change without changing the installed binaries.
  // installSection.nsh only decides which processes the setup program stops before
  // it writes files. It changes no installed file, host registration or update step.
  // Nor does the setup window (scripts/windows-setup/), which an update never opens.
  for (const file of [
    "electron-builder.base.cjs",
    "electron-builder.win.cjs",
    "scripts/windows-nsis/installer.nsh",
    "scripts/windows-nsis/split.mjs",
    "scripts/windows-nsis/extract.ps1",
    "scripts/windows-browser-handoff.nsh",
    "build/formicand.ico",
    "scripts/build-computer-use.mjs",
    "scripts/build-desktop-motion.mjs",
    "scripts/browser-handoff/extension/gravity.js",
    "desktop/backend.cjs",
    "desktop/data-move.cjs",
    "desktop/data-place.cjs",
    "desktop/profile.cjs",
    "desktop/product-name.cjs",
    "desktop/update-lifecycle.cjs",
    "scripts/data-home.cjs",
    "src/gui/windows-helper/Cargo.toml",
    "src/gui/windows-helper/Cargo.lock",
    ...(await readdir(join(packager.projectDir, "src/gui/windows-helper/src"), { recursive: true }))
      .filter((name) => name.endsWith(".rs"))
      .sort()
      .map((name) => "src/gui/windows-helper/src/" + name.replaceAll("\\", "/")),
    ...(await readdir(join(packager.projectDir, "desktop/windows-motion")))
      .sort()
      .map((name) => "desktop/windows-motion/" + name)
  ]) {
    runtime.update(file + "\0" + (await digest(join(packager.projectDir, file), "sha256", "hex")));
  }
  async function visit(relative) {
    const entries = await readdir(join(appOutDir, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        await visit(name);
        continue;
      }
      if (!entry.isFile()) throw new Error("Unexpected link in Windows package: " + name);
      const member = name.startsWith(appPrefix) ? name.slice(appPrefix.length) : undefined;
      const file = join(appOutDir, name);
      const dependency = member?.startsWith("node_modules/") || member?.startsWith("chromium/");
      if (member && !dependency && !bootstrap.has(member) && !/\.(exe|node|dll)$/i.test(member)) {
        // A desktop rollback must still be able to open the user's persistent state.
        if (member.startsWith("dist/src/storage/"))
          runtime.update(name + "\0" + (await digest(file, "sha256", "hex")));
        const dest = join(tree, member);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(file, dest);
      } else {
        // Keep using the installed binaries compiled from the inputs above.
        if (member === "dist/desktop/motion.node" || member === "dist/src/gui/formicand-computer-use.exe") {
          native.push(member);
          runtime.update(name + "\0");
          continue;
        }
        const unsignedHelper =
          member && /^dist\/src\/gui\/formicand-computer-use-cua\/cua-driver(?:-uia)?\.exe$/.test(member);
        runtime.update(
          name +
            "\0" +
            (await digest(unsignedHelper ? join(packager.projectDir, member) : file, "sha256", "hex"))
        );
        if (member && !dependency) native.push(member);
      }
    }
  }
  try {
    await visit("");
    const descriptor = { format: 1, runtime: runtime.digest("hex"), native };
    await writeFile(join(app, "windows-runtime.json"), JSON.stringify(descriptor));
    await writeFile(join(tree, "windows-runtime.json"), JSON.stringify(descriptor));
    const archive = join(work, "code.asar");
    await createPackage(tree, archive, { dot: true });
    const name = `Formicand-${version}-win-x64-code.cab`;
    const cabinet = join(output, name);
    // A one-member cabinet can be Authenticode-signed by the same signer as NSIS.
    await exec(
      join(process.env.SystemRoot, "System32", "makecab.exe"),
      ["/D", "CompressionType=MSZIP", archive, cabinet],
      { windowsHide: true }
    );
    await packager.signIf(cabinet);
    const code = {
      format: 1,
      runtime: descriptor.runtime,
      name,
      size: (await stat(cabinet)).size,
      digest: await digest(cabinet, "sha512", "base64")
    };
    const options = packager.platformSpecificBuildOptions;
    options.releaseInfo = { ...(options.releaseInfo ?? packager.config.releaseInfo), formicandCode: code };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
