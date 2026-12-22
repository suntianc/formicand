const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { codeRoot } = require("./windows-release-state.cjs");

const exec = promisify(execFile);
const maxCabinet = 128 * 1024 * 1024;
async function readOptional(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}
async function downloadCabinet(fetchImpl, url, info, file, signal) {
  const response = await fetchImpl(url, { signal, redirect: "follow" });
  if (!response.ok || !response.body) throw new Error("应用代码下载失败");
  const hash = createHash("sha512");
  let size = 0;
  const out = await fs.open(file, "wx");
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > info.size) throw new Error("更新文件大小不符");
      hash.update(chunk);
      await out.writeFile(chunk);
    }
  } finally {
    await out.close();
  }
  if (size !== info.size || hash.digest("base64") !== info.digest) throw new Error("更新文件校验失败");
}
// Use Electron's ASAR-aware filesystem. Pi and external tools subsequently read real paths.
async function materialize(archive, dest) {
  for (const entry of await fs.readdir(archive, { withFileTypes: true })) {
    if (
      /[<>:"/\\|?*]/.test(entry.name) ||
      Array.from(entry.name).some((c) => c.charCodeAt(0) < 32) ||
      /[. ]$/.test(entry.name) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(entry.name)
    )
      throw new Error("更新包含非法文件名");
    const source = path.join(archive, entry.name),
      target = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(target);
      await materialize(source, target);
    } else if (entry.isFile()) await fs.writeFile(target, await fs.readFile(source), { flag: "wx" });
    else throw new Error("更新包含不支持的文件类型");
  }
}
/**
 * The code-only update for this installation, read before anything downloads: undefined when the
 * release has none or needs a different runtime, `{ failed: true }` when this code rolled back before.
 */
async function windowsCodeTarget({ info, version, base, key }) {
  const name = `Formicand-${version}-win-x64-code.cab`;
  if (
    !info ||
    info.format !== 1 ||
    info.name !== name ||
    !/^[a-zA-Z0-9+/]{86}==$/.test(info.digest) ||
    !Number.isSafeInteger(info.size) ||
    info.size < 1 ||
    info.size > maxCabinet ||
    !/^[a-f0-9]{64}$/.test(info.runtime)
  )
    return;
  const local = await readOptional(path.join(base, "windows-runtime.json"));
  if (local?.format !== 1 || local.runtime !== info.runtime) return;
  const id = createHash("sha256")
    .update(key + info.digest)
    .digest("hex")
    .slice(0, 32);
  const dest = codeRoot(base, id);
  try {
    await fs.access(dest + ".failed");
    return { failed: true };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { id, dest, name, local };
}
async function prepareWindowsCode({ info, version, base, key, repository, fetchImpl, updater, signal }) {
  const target = await windowsCodeTarget({ info, version, base, key });
  if (!target || target.failed) return target;
  const { id, dest, name, local } = target;
  const staged = await readOptional(path.join(dest, "staged.json"));
  if (staged?.digest === info.digest && staged.version === version) {
    return { id };
  }
  const versions = path.dirname(dest);
  await fs.mkdir(versions, { recursive: true });
  const work = await fs.mkdtemp(path.join(versions, ".stage-"));
  try {
    const cabinet = path.join(work, "update.cab"),
      archive = path.join(work, "code.asar");
    const config = await updater.configOnDisk.value;
    const url =
      config.provider === "generic"
        ? new URL(name, config.url.replace(/\/?$/, "/"))
        : new URL(
            `https://github.com/${repository.owner}/${repository.repo}/releases/download/v${version}/${name}`
          );
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
      throw new Error("更新地址必须使用 HTTPS");
    await downloadCabinet(fetchImpl, url, info, cabinet, signal);
    // Read publisher policy only from the installed updater configuration.
    const { publisherName } = config;
    if (publisherName) {
      const publishers = Array.isArray(publisherName) ? publisherName : [publisherName];
      if (!publishers.length || (await updater.verifyUpdateCodeSignature(publishers, cabinet)))
        throw new Error("应用代码的 Authenticode 签名无效");
    } else if (!version.startsWith("0.") && !version.includes("-"))
      // Same rule as the release scripts: before 1.0 every version is a preview and may be unsigned.
      throw new Error("正式版应用更新缺少发布者");
    // expand.exe can lose non-ASCII characters in arguments. Pass the install path via cwd.
    await exec(
      path.join(process.env.SystemRoot, "System32", "expand.exe"),
      [path.basename(cabinet), path.basename(archive)],
      { cwd: work, windowsHide: true, timeout: 120_000, signal }
    );
    const root = path.join(work, "app");
    await fs.mkdir(root);
    // Electron caches ASAR handles until process exit. Keep the temporary archive
    // in a short-lived process so Windows can remove it immediately after staging.
    await exec(process.execPath, [__filename, archive, root, local.runtime, version], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      timeout: 120_000,
      signal
    });
    for (const member of local.native) {
      const target = path.join(root, member);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(path.join(base, member), target, require("node:fs").constants.COPYFILE_EXCL);
    }
    await fs.writeFile(
      path.join(root, "staged.json"),
      JSON.stringify({ digest: info.digest, version, profile: key }),
      {
        flag: "wx"
      }
    );
    signal.throwIfAborted();
    await fs.rename(root, dest);
    return { id };
  } finally {
    const disk = process.versions.electron ? require("original-fs").promises : fs;
    await disk.rm(work, { recursive: true, force: true, maxRetries: 4 });
  }
}
module.exports = { prepareWindowsCode, windowsCodeTarget };

if (require.main === module) {
  const [archive, dest, expected, version] = process.argv.slice(2);
  (async () => {
    const runtime = await readOptional(path.join(archive, "windows-runtime.json"));
    const manifest = await readOptional(path.join(archive, "package.json"));
    if (
      runtime?.runtime !== expected ||
      manifest?.version !== version ||
      manifest.main !== "desktop/windows-entry.cjs"
    )
      throw new Error("应用代码与安装版本不匹配");
    await materialize(archive, dest);
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
