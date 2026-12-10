import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * A Mac App icon from an exported 1024 px tile: the standard alpha margin is
 * added (macOS does not mask custom App icons, so an opaque padded PNG would
 * look square), then every size goes into one .icns.
 */
export async function buildMacIcon({ source, master, icns, work }) {
  const iconset = join(
    work,
    `${icns
      .split("/")
      .at(-1)
      .replace(/\.icns$/, "")}.iconset`
  );
  await mkdir(iconset, { recursive: true });
  execFileSync(
    "/usr/bin/xcrun",
    [
      "swift",
      "-module-cache-path",
      join(work, "swift-module-cache"),
      resolve("scripts/render-desktop-icon.swift"),
      source,
      master
    ],
    { stdio: "inherit" }
  );
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      execFileSync(
        "/usr/bin/sips",
        [
          "--resampleHeightWidth",
          String(size * scale),
          String(size * scale),
          master,
          "--out",
          join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`)
        ],
        { stdio: "ignore" }
      );
    }
  }
  execFileSync("/usr/bin/iconutil", ["--convert", "icns", "--output", icns, iconset], { stdio: "ignore" });
}
