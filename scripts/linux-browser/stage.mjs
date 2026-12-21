import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";

// Linux Queen runs on servers with no desktop libraries. These upstream
// packs link against a smaller set of libraries and ship the extra ones.
const version = "153.0.0";
const hashes = {
  arm64: "b6874fc0d7af15e16a15ef1b73177731f698c296c73d26aa4a90840c0777a338",
  x64: "91b9f56d35a2cbb14279a1cbdaf1c86c0faa5fd82315bdd7334ff93bf35f224d"
};

async function serverPack(root, browserVersion) {
  const digest = hashes[process.arch];
  if (!digest || browserVersion.split(".")[0] !== version.split(".")[0])
    throw new Error("缺少与 Playwright 匹配的 Linux Queen 浏览器，请检查架构与 Chromium 版本");
  const name = "chromium-v" + version + "-pack." + process.arch + ".tar";
  const cache = join(root, ".tmp", "agent-browser");
  const path = join(cache, name);
  const cached = await readFile(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const valid = (bytes) => createHash("sha256").update(bytes).digest("hex") === digest;
  if (cached && valid(cached)) return cached;
  const url = "https://github.com/Sparticuz/chromium/releases/download/v" + version + "/" + name;
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error("下载 " + name + " 失败，HTTP " + String(response.status));
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!valid(bytes)) throw new Error(name + " 校验不符");
  await mkdir(cache, { recursive: true });
  await writeFile(path, bytes);
  return bytes;
}

export async function stageServerBrowser(destination, root, browserVersion, chromiumNotices) {
  const pack = await serverPack(root, browserVersion);
  // Read only the checked pack. Use the same bundled font as the PDF reader.
  await mkdir(destination, { recursive: true });
  const unpack = (input, ...files) =>
    execFileSync("tar", ["-xf", "-", "-C", destination, ...files], { input });
  const binary = "chromium.br";
  const archives = ["al2023.tar.br", "swiftshader.tar.br"];
  unpack(pack, binary, ...archives);
  for (const name of [binary, ...archives]) {
    const file = join(destination, name);
    const contents = brotliDecompressSync(await readFile(file));
    if (name === binary)
      await writeFile(join(destination, "chrome-headless-shell"), contents, { mode: 0o755 });
    else unpack(contents);
    await rm(file);
  }
  await cp(new URL("./fonts.conf", import.meta.url), join(destination, "fonts.conf"));
  await cp(new URL("./LICENSE", import.meta.url), join(destination, "LICENSE.sparticuz"));
  await cp(chromiumNotices, join(destination, "LICENSE.headless_shell"));
}
