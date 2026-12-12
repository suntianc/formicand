import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { macInstallTarget, verifyAndWarmMacBundle } from "../desktop/mac-release-update.cjs";
import { formicandHome } from "./data-home.cjs";
import { buildMacApplication } from "./mac-application.mjs";
import { macInstallRuntime } from "./mac-install-runtime.mjs";
import { macPackagingEnvironment, pinnedReleaseCertificate } from "./mac-signing.mjs";

const exec = promisify(execFile);
const executable = (bundle) => join(bundle, "Contents/MacOS/Formicand");

async function directoryId(bundle) {
  try {
    const info = await lstat(bundle, { bigint: true });
    if (!info.isDirectory()) throw new Error(`安装位置必须是实际的应用目录：${bundle}`);
    return info.ino;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function stageLocalMacApp({ appPath, next, version, target, run = exec }) {
  try {
    await run("/bin/cp", ["-cR", appPath, next]);
  } catch (error) {
    console.warn("克隆应用失败，改用 ditto 复制", error.code);
    // Cross-volume copies and non-APFS volumes may not support cloning.
    await rm(next, { recursive: true, force: true });
    await run("/usr/bin/ditto", [appPath, next]);
  }
  await verifyAndWarmMacBundle({ next, version, target, run });
}

// Only remove the previous bundle after the replacement window and its own
// execution host are ready. Preserve the backup if recovery itself fails.
export async function activateMacApp({ bundle, stage, original, runtime }) {
  const previous = join(stage, "previous.app");
  const next = join(stage, "Formicand.app");
  async function checkTarget() {
    if ((await directoryId(bundle)) !== original) throw new Error("安装位置已发生变化，取消替换。");
    if ((await readdir(dirname(bundle))).some((name) => name.startsWith(".formicand-update-")))
      throw new Error("有已准备的应用更新，请先完成更新再安装。");
  }
  const replacement = await directoryId(next);
  if (replacement === undefined) throw new Error("待安装的应用不存在。");
  async function checkReplacement() {
    if ((await directoryId(bundle)) !== replacement) throw new Error("安装期间目标应用已被替换，保留现场。");
  }
  await checkTarget();
  const wasRunning = await runtime.stop();
  let moved = false;
  let swapped = false;
  try {
    await checkTarget();
    if (original !== undefined) {
      await rename(bundle, previous);
      moved = true;
    }
    await rename(next, bundle);
    swapped = true;
    await runtime.launch();
    await checkReplacement();
  } catch (error) {
    try {
      if (swapped) {
        await checkReplacement();
        await runtime.stop({ rollback: true });
        await checkReplacement();
        await rename(bundle, next);
      }
      if (moved) await rename(previous, bundle);
      if (original !== undefined && wasRunning && (await directoryId(bundle)) === original)
        await runtime.launch({ recovery: true });
    } catch (recovery) {
      throw new AggregateError([error, recovery], `安装失败，自动恢复未完成，请检查 ${stage} 和 ${bundle}`);
    }
    throw error;
  }
}

async function installMacApp(destination) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("本机安装需要 Apple Silicon Mac。");
  if (basename(destination) !== "Formicand.app") throw new Error("请指定完整的 Formicand.app 路径。");
  const bundle = join(await realpath(dirname(destination)), "Formicand.app");
  const original = await directoryId(bundle);
  const current =
    original === undefined ? undefined : await macInstallTarget({ execPath: executable(bundle) });
  if (original !== undefined && !current) throw new Error("无法原位更新，请检查原应用的签名和写入权限。");
  const packaging = macPackagingEnvironment({
    ...process.env,
    FORMICAND_MAC_SIGNING_IDENTITY:
      process.env.FORMICAND_MAC_SIGNING_IDENTITY?.trim() || (await pinnedReleaseCertificate())?.toUpperCase()
  });
  if (packaging.mode === "adhoc")
    throw new Error("请通过 FORMICAND_MAC_SIGNING_IDENTITY 指定与安装目标一致的签名证书。");
  const userData = resolve(process.env.FORMICAND_DESKTOP_DATA || formicandHome());
  const version = JSON.parse(await readFile("package.json", "utf8")).version;
  const stage = join(dirname(bundle), ".formicand-install");
  try {
    await mkdir(stage, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      `请确认没有其他安装在运行。上次安装若已中断，请检查 ${stage}/previous.app，保留备份后移走 ${stage} 再重试。`
    );
  }
  try {
    const output = await mkdtemp(resolve(".tmp/local-mac-"));
    try {
      const { appPath } = await buildMacApplication({ output, version, packaging });
      const target = current ?? (await macInstallTarget({ execPath: executable(appPath) }));
      if (!target) throw new Error("新应用缺少可用于后续更新的签名。");
      await stageLocalMacApp({ appPath, next: join(stage, "Formicand.app"), version, target });
    } finally {
      await rm(output, { recursive: true, force: true });
    }
    const runtime = await macInstallRuntime(bundle, userData);
    console.time("Mac restart");
    await activateMacApp({ bundle, stage, original, runtime });
    console.timeEnd("Mac restart");
    await rm(join(stage, "previous.app"), { recursive: true, force: true });
  } finally {
    if ((await directoryId(join(stage, "previous.app"))) === undefined)
      await rm(stage, { recursive: true, force: true });
    else console.error(`旧应用保留在 ${stage}/previous.app`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: { destination: { type: "string", default: "/Applications/Formicand.app" } }
  });
  await installMacApp(resolve(values.destination));
}
