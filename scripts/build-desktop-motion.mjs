import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { gravityByPeriod, gravityFrames } from "../web/assets/ui/gravity.js";

// Bake the same 14px paths used by Web Animations into both native modules.
// The renderer sends only a variant name, never keyframes or an asset path.
function gravityHeader() {
  const variants = Object.values(gravityByPeriod);
  const paths = variants.map((name) => {
    const frames = gravityFrames(name);
    const tracks = [0, 1, 2].map((i) =>
      frames.map((frame) => "{" + frame[i].map((n) => Math.round(n * 1000)).join(",") + "}").join(",\n")
    );
    return `inline constexpr Path ${name} = {{${tracks.join("},\n{")}}};`;
  });
  return `#pragma once
#include <cstdint>
namespace gravity {
struct Point { std::uint16_t x, y, width, height; };
using Path = Point[3][${gravityFrames(variants[0]).length}];
${paths.join("\n")}
}
`;
}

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
    const paths = gravityHeader();
    writeFileSync(join(staging, "gravity-paths.h"), paths);
    let fingerprint;
    if (windows) {
      const require = createRequire(import.meta.url);
      const digest = createHash("sha256");
      digest.update(
        JSON.stringify([process.arch, process.version, require("node-gyp/package.json").version])
      );
      digest.update(readFileSync(new URL(import.meta.url)));
      digest.update(paths);
      for (const file of ["binding.gyp", "motion.cpp", "gravity.h"]) {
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
          "-I",
          staging,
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
