import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const version = "0.69.0";
const tag = "cua-driver-rs-v" + version;
const repository = "https://github.com/trycua/cua";
const raw = "https://raw.githubusercontent.com/trycua/cua/" + tag;
const cache = ".tmp/windows-computer-use/cua-cache";

async function sha256(file) {
  try {
    return createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function obtain(url, name, expected) {
  const path = join(cache, name);
  if ((await sha256(path)) === expected) return path;
  const stage = await mkdtemp(join(cache, "download-"));
  try {
    const temporary = join(stage, name);
    execFileSync(
      "curl.exe",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--retry",
        "2",
        "--max-time",
        "180",
        "--output",
        temporary,
        url
      ],
      { stdio: "inherit", windowsHide: true }
    );
    if ((await sha256(temporary)) !== expected) throw new Error("Invalid Cua Driver SHA-256: " + name);
    await rename(temporary, path);
    return path;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function stageWindowsCua() {
  await mkdir(cache, { recursive: true });
  const archive = await obtain(
    repository + "/releases/download/" + tag + "/cua-driver-rs-" + version + "-windows-x86_64-binary.zip",
    "cua-" + version + "-x64.zip",
    "5c15c75b7c9e3d675dd68a4bb3b619ce4c64afee55cfd1d4c537b9dce9299088"
  );
  await obtain(
    raw + "/LICENSE.md",
    "LICENSE.md",
    "c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9"
  );
  await obtain(
    raw + "/libs/cua-driver/rust/THIRD_PARTY_NOTICES.md",
    "THIRD_PARTY_NOTICES.md",
    "5860ee54b73d3d84f8af8a3c3fc996739755297d91e259314416378548ee8f6d"
  );
  const dest = "dist/src/gui/formicand-computer-use-cua";
  await mkdir(dest, { recursive: true });
  execFileSync("tar.exe", ["-xf", archive, "-C", dest, "cua-driver.exe", "cua-driver-uia.exe"], {
    stdio: "inherit",
    windowsHide: true
  });
}
