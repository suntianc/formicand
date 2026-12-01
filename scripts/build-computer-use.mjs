import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile, access, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stageWindowsCua } from "./stage-windows-cua.mjs";
if (process.platform === "win32" && process.arch === "x64") {
  await stageWindowsCua();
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
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      [
        "metadata",
        "--manifest-path",
        "src/gui/windows-helper/Cargo.toml",
        "--format-version",
        "1",
        "--locked"
      ],
      { encoding: "utf8" }
    )
  );
  const notices = [];
  for (const pkg of metadata.packages.filter((pkg) => pkg.source)) {
    const source = dirname(pkg.manifest_path);
    const files = (await readdir(source))
      .filter((name) => /^(?:license|copying|copyright|notice|unlicense)(?:[-.]|$)/i.test(name))
      .sort();
    if (!files.length) throw new Error("Missing Rust license: " + pkg.name);
    for (const file of files)
      notices.push(
        pkg.name + " " + pkg.version + " / " + file + "\n" + (await readFile(join(source, file), "utf8"))
      );
  }
  await writeFile(join(targetDir, "third-party-notices.txt"), notices.join("\n\n"));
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
  "src/gui/macos-island.swift",
  "src/gui/macos-sharing.swift"
]);
