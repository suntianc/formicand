const path = require("node:path");
const fs = require("node:fs/promises");
const { createWriteStream } = require("node:fs");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");

const execute = promisify(execFile);
const stagePrefix = ".formicand-update-";

/**
 * The App bundle this process runs from, when it can be replaced in place: not translocated, not on a
 * mounted image, writable along with its folder, and signed with a certificate that a later build can match.
 */
async function macInstallTarget({ execPath, run = execute }) {
  const bundle = path.resolve(execPath, "../../..");
  if (!bundle.endsWith(".app") || bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/"))
    return undefined;
  try {
    await fs.access(path.dirname(bundle), fs.constants.W_OK);
    await fs.access(bundle, fs.constants.W_OK);
  } catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes(error?.code)) return undefined;
    throw error;
  }
  const { stdout = "", stderr = "" } = await run("/usr/bin/codesign", [
    "--display",
    "--requirements",
    "-",
    bundle
  ]);
  const requirement = /^designated => (.+)$/m.exec(`${stdout}\n${stderr}`)?.[1]?.trim();
  // An ad-hoc signature names only its own code hash, which no other build can satisfy.
  if (!requirement || requirement.startsWith("cdhash ")) return undefined;
  return { bundle, requirement, executable: path.basename(execPath) };
}

/** Unpacked updates left beside the App when an earlier install was interrupted before the swap. */
async function removeMacLeftovers(bundle) {
  const folder = path.dirname(bundle);
  for (const name of await fs.readdir(folder)) {
    if (!name.startsWith(stagePrefix)) continue;
    try {
      await fs.rm(path.join(folder, name), { recursive: true, force: true });
    } catch (error) {
      console.warn("无法清理上次中断的 Formicand 更新", error?.code);
    }
  }
}

/** The version whose in-place install failed on this Mac; that version is offered as a download instead. */
async function failedMacVersion(file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The archive and checksum a release publishes for in-place Mac updates, only from that release's own downloads. */
function macUpdateAsset(release, { owner, repo }) {
  const name = `Formicand-${release.version}-mac-arm64.zip`;
  const prefix = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(release.tag)}/`;
  const find = (file) =>
    Array.isArray(release.assets)
      ? release.assets.find((asset) => asset?.name === file && asset.browser_download_url === prefix + file)
      : undefined;
  const archive = find(name);
  const checksum = find(name + ".sha256");
  if (!archive || !checksum) return undefined;
  return {
    name,
    url: archive.browser_download_url,
    checksumUrl: checksum.browser_download_url,
    ...(Number.isSafeInteger(archive.size) && archive.size > 0 ? { size: archive.size } : {})
  };
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of (await fs.open(file)).createReadStream()) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Download the archive and accept it only when it matches the SHA-256 the release lists for it. An archive
 * already downloaded for this version is reused; archives of other versions are removed.
 */
async function downloadMacUpdate({ asset, directory, fetchImpl, onProgress, stallMs = 60_000 }) {
  const listed = await fetchImpl(asset.checksumUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (!listed.ok) throw new Error(`GitHub ${listed.status}`);
  const expected = /^([a-f0-9]{64})[ \t]+\*?([^\r\n]+?)\s*$/i.exec(await listed.text());
  if (!expected || expected[2] !== asset.name)
    throw new Error("The checksum file does not name the update archive");
  const digest = expected[1].toLowerCase();
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, asset.name);
  const partial = file + ".partial";
  for (const name of await fs.readdir(directory))
    if (/-mac-arm64\.zip(?:\.partial)?$/.test(name) && name !== asset.name)
      await fs.rm(path.join(directory, name), { force: true });
  try {
    if ((await sha256File(file)) === digest) return file;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  // net.fetch never times out a stalled body, so a download that stops receiving data is abandoned.
  const controller = new AbortController();
  let stalled;
  const alive = () => {
    clearTimeout(stalled);
    stalled = setTimeout(() => controller.abort(new Error("The update download stalled")), stallMs);
  };
  try {
    alive();
    const response = await fetchImpl(asset.url, { redirect: "follow", signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`GitHub ${response.status}`);
    const total = Number(response.headers.get("content-length")) || asset.size;
    const hash = createHash("sha256");
    let downloaded = 0;
    await pipeline(
      Readable.fromWeb(response.body),
      async function* (source) {
        for await (const chunk of source) {
          alive();
          hash.update(chunk);
          downloaded += chunk.length;
          onProgress(downloaded, total);
          yield chunk;
        }
      },
      createWriteStream(partial, { mode: 0o600 })
    );
    if (hash.digest("hex") !== digest) throw new Error("The update archive differs from its listed SHA-256");
    await fs.rename(partial, file);
  } finally {
    clearTimeout(stalled);
    await fs.rm(partial, { force: true });
  }
  return file;
}

/** Both downloaded updates and local installs verify the staged copy before executing it. */
async function verifyAndWarmMacBundle({ next, target, version, run = execute }) {
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${target.requirement}`, next]);
  const { stdout } = await run("/usr/bin/plutil", [
    "-extract",
    "CFBundleShortVersionString",
    "raw",
    "-o",
    "-",
    path.join(next, "Contents/Info.plist")
  ]);
  if (stdout.trim() !== version) throw new Error("The update archive carries a different version");
  // The first run of a new App waits seconds for the system's scan of the whole bundle. Running it once
  // now, while the old App still serves, moves that wait out of the restart; the result survives the swap.
  // It only saves time: if it fails, the restart pays the scan instead.
  try {
    await run(path.join(next, "Contents/MacOS", target.executable), ["-e", ""], {
      env: { ELECTRON_RUN_AS_NODE: "1" },
      timeout: 120_000
    });
  } catch (error) {
    console.warn("新版本 App 没能提前运行，重启时会多等系统扫描", error?.message);
  }
}

/**
 * Unpack beside the installed App, so the final swap is two renames on one volume, and keep the new
 * App only if it is signed by the same certificate as this one and carries the release's version.
 */
async function stageMacBundle({ archive, target, version, run = execute }) {
  const stage = await fs.mkdtemp(path.join(path.dirname(target.bundle), stagePrefix));
  try {
    await run("/usr/bin/ditto", ["-x", "-k", archive, stage]);
    const next = path.join(stage, "Formicand.app");
    await verifyAndWarmMacBundle({ next, target, version, run });
    return stage;
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Runs detached after this process exits ($1 pid, $2 App, $3 staging folder, $4 archive, $5 failure record,
 * $6 version, $7 "1" to open the App afterwards): swap the bundles by rename and open the new App when asked,
 * removing the old App only after that. If the swap fails, put the old App back, record the version so the
 * next start offers a download instead, and keep the staging folder whenever it still holds the only copy of
 * the old App. It also stops waiting on an unreaped zombie.
 */
const macSwapScript = [
  'while s=$(ps -o stat= -p "$1" 2>/dev/null) && [ "${s#Z}" = "$s" ]; do sleep 0.05; done',
  'if mv "$2" "$3/previous.app"; then',
  '  if mv "$3/Formicand.app" "$2"; then',
  '    rm -f "$4"',
  '    if [ "$7" = 1 ]; then /usr/bin/open "$2"; fi',
  '    exec rm -rf "$3"',
  "  fi",
  '  mv "$3/previous.app" "$2"',
  "fi",
  'printf \'%s\\n\' "$6" > "$5"',
  'if [ -d "$2" ]; then rm -rf "$3"; fi',
  'rm -f "$4"',
  'if [ "$7" = 1 ]; then exec /usr/bin/open "$2"; fi'
].join("\n");

module.exports = {
  downloadMacUpdate,
  failedMacVersion,
  macInstallTarget,
  macSwapScript,
  macUpdateAsset,
  removeMacLeftovers,
  stageMacBundle,
  verifyAndWarmMacBundle
};
