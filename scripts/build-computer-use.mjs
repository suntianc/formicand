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
const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`;
async function buildHelper(name, sources) {
  const output = `dist/src/gui/${name}`;
  const digest = createHash("sha256").update(target);
  for (const source of sources) digest.update(await readFile(source));
  const hash = digest.digest("hex");
  if (
    (await access(output).then(
      () => true,
      () => false
    )) &&
    // eslint-disable-next-line no-restricted-syntax -- 首次构建没有记录，读不到摘要时重建该程序
    (await readFile(`${output}.sha256`, "utf8").catch(() => "")) === hash
  )
    return;
  execFileSync(
    "/usr/bin/xcrun",
    ["swiftc", "-target", target, "-parse-as-library", "-O", ...sources, "-o", output],
    { stdio: "inherit" }
  );
  await writeFile(`${output}.sha256`, hash);
}
await mkdir("dist/src/gui", { recursive: true });
await buildHelper("formicand-computer-use-consent", ["src/gui/macos-consent.swift"]);
await buildHelper("formicand-computer-use", [
  "src/gui/macos-helper.swift",
  "src/gui/macos-cursor.swift",
  "src/gui/macos-sharing.swift"
]);
