import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";

function buildMotion() {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") return;
  const packaging = process.argv.includes("--package");
  const output = windows && packaging ? "dist/desktop/packaging" : "dist/desktop";
  mkdirSync(output, { recursive: true });
  const destination = join(output, "motion.node");
  const stamp = join(output, "motion.sha256");
  const staging = mkdtempSync(join(output, ".motion-"));
  try {
    const binary = join(staging, "motion.node");
    let fingerprint;
    if (windows) {
      const require = createRequire(import.meta.url);
      const digest = createHash("sha256");
      digest.update(
        JSON.stringify([process.arch, process.version, require("node-gyp/package.json").version])
      );
      digest.update(readFileSync(new URL(import.meta.url)));
      for (const file of ["binding.gyp", "motion.cpp", "ant.h"]) {
        const source = readFileSync(join("desktop/windows-motion", file));
        digest.update(source);
        writeFileSync(join(staging, file), source);
      }
      // A second dev launch must be able to use the DLL locked by the first window.
      if (!packaging) {
        fingerprint = digest.digest("hex");
        if (existsSync(destination) && existsSync(stamp) && readFileSync(stamp, "utf8") === fingerprint)
          return;
      }
      execFileSync(process.execPath, [require.resolve("node-gyp/bin/node-gyp.js"), "rebuild"], {
        cwd: staging,
        stdio: "inherit",
        windowsHide: true
      });
      renameSync(join(staging, "build/Release/motion.node"), binary);
    } else
      execFileSync(
        "/usr/bin/xcrun",
        [
          "clang++",
          "-std=c++17",
          "-O2",
          "-fobjc-arc",
          "-mmacosx-version-min=14.0",
          "-bundle",
          "-undefined",
          "dynamic_lookup",
          "-framework",
          "AppKit",
          "-framework",
          "QuartzCore",
          "-I",
          resolve(process.execPath, "../../include/node"),
          "desktop/motion.mm",
          "-o",
          binary
        ],
        { stdio: "inherit" }
      );
    try {
      renameSync(binary, destination);
    } catch (error) {
      if (windows && !packaging && ["EBUSY", "EPERM"].includes(error.code))
        throw new Error("Close the running development desktop to rebuild its changed motion module.", {
          cause: error
        });
      throw error;
    }
    if (fingerprint) {
      writeFileSync(join(staging, "motion.sha256"), fingerprint);
      renameSync(join(staging, "motion.sha256"), stamp);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

buildMotion();
