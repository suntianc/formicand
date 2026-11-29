import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile, access } from "node:fs/promises";
if (process.platform === "win32" && process.arch === "x64") {
  const target = "x86_64-pc-windows-msvc";
  const targetDir = ".tmp/windows-computer-use";
  execFileSync(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--target",
      target,
      "--manifest-path",
      "src/gui/windows-helper/Cargo.toml",
      "--target-dir",
      targetDir
    ],
    { stdio: "inherit" }
  );
  await mkdir("dist/src/gui", { recursive: true });
  await copyFile(
    `${targetDir}/${target}/release/formicand-computer-use.exe`,
    "dist/src/gui/formicand-computer-use.exe"
  );
}
if (process.platform !== "darwin") process.exit(0);
const source = "src/gui/macos-helper.swift";
const output = "dist/src/gui/formicand-computer-use";
const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`;
const hash = createHash("sha256")
  .update(target)
  .update(await readFile(source))
  .digest("hex");
if (
  (await access(output).then(
    () => true,
    () => false
  )) &&
  // eslint-disable-next-line no-restricted-syntax -- 首次构建还没有 .sha256 文件，读不到时按空哈希触发重新编译
  (await readFile(`${output}.sha256`, "utf8").catch(() => "")) === hash
)
  process.exit(0);
await mkdir("dist/src/gui", { recursive: true });
execFileSync(
  "/usr/bin/xcrun",
  ["swiftc", "-target", target, "-parse-as-library", "-O", source, "-o", output],
  {
    stdio: "inherit"
  }
);
await writeFile(`${output}.sha256`, hash);
