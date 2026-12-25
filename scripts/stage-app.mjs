import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, glob, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { minimatch } from "minimatch";
import { stageBrowser } from "./stage-browser.mjs";
import { macDependencySource } from "./mac-package-dependencies.mjs";
import { UNUSED_DEPENDENCY_FILES } from "./unused-files.cjs";

/**
 * A program that runs without Electron, for one installed copy: a pinned Node
 * and an app folder with what the program reads at run time and only the npm
 * packages it reaches. Every installer lays these two folders out side by side.
 */

/** Node's own build for each target, pinned by version and SHA-256 from nodejs.org. */
export const NODE = {
  version: "22.23.5",
  builds: {
    "darwin-arm64": {
      file: "node-v22.23.5-darwin-arm64.tar.gz",
      sha256: "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d"
    },
    "linux-x64": {
      file: "node-v22.23.5-linux-x64.tar.xz",
      sha256: "cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8"
    },
    "linux-arm64": {
      file: "node-v22.23.5-linux-arm64.tar.xz",
      sha256: "2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09"
    },
    "win32-x64": {
      file: "node-v22.23.5-win-x64.zip",
      sha256: "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3"
    }
  }
};

/** Leftovers of the build that an install never reads. */
const SKIPPED = /\.(?:map|tsbuildinfo|d\.[cm]?ts|sha256)$|(?:^|\/)\.staging(?:\/|$)/;

const exists = (path) =>
  access(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  );

/**
 * The lockfile paths of the packages `roots` need, resolved the way Node does:
 * from the requiring package's folder up to the top node_modules. Optional
 * dependencies another platform needs are absent from disk and left out.
 */
export function dependencyClosure(lock, roots, present = () => true) {
  const packages = lock.packages;
  const resolveFrom = (from, name) => {
    let base = from;
    for (;;) {
      const candidate = posix.join(base, "node_modules", name);
      if (packages[candidate]) return candidate;
      if (!base) return undefined;
      const parent = base.lastIndexOf("/node_modules/");
      base = parent === -1 ? "" : base.slice(0, parent);
    }
  };
  const found = new Set();
  const visit = (from, name, optional) => {
    const path = resolveFrom(from, name);
    if (!path || !present(path)) {
      if (optional) return;
      throw new Error(`package-lock.json 里找不到 ${name}（被 ${from || "根目录"} 依赖）`);
    }
    if (found.has(path)) return;
    found.add(path);
    const entry = packages[path];
    for (const dependency of Object.keys(entry.dependencies ?? {})) visit(path, dependency, false);
    for (const dependency of Object.keys(entry.optionalDependencies ?? {})) visit(path, dependency, true);
    // Peer dependencies are installed beside the package; a missing optional peer stays missing.
    for (const dependency of Object.keys(entry.peerDependencies ?? {}))
      visit(path, dependency, entry.peerDependenciesMeta?.[dependency]?.optional === true);
  };
  for (const name of roots) visit("", name, false);
  return [...found].sort();
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载失败：${url}（HTTP ${String(response.status)}）`);
  return Buffer.from(await response.arrayBuffer());
}

/** The unpacked Node build for a target, from a cache under .tmp checked against its pinned hash. */
async function nodeBuild(target) {
  const build = NODE.builds[target];
  if (!build) throw new Error(`没有 ${target} 的 Node 构建`);
  const cache = resolve(".tmp/agent-node", NODE.version, target);
  const ready = join(cache, "ready");
  if ((await exists(ready)) && (await readFile(ready, "utf8")) === build.sha256) return cache;
  const archive = await download(`https://nodejs.org/dist/v${NODE.version}/${build.file}`);
  const digest = createHash("sha256").update(archive).digest("hex");
  if (digest !== build.sha256) throw new Error(`${build.file} 校验不符：${digest}`);
  await rm(cache, { recursive: true, force: true });
  await mkdir(cache, { recursive: true });
  const file = join(cache, build.file);
  await writeFile(file, archive);
  // bsdtar (macOS, Windows 10 1803+) and GNU tar with xz both read these archives.
  execFileSync("tar", ["-xf", file, "-C", cache, "--strip-components", "1"], { stdio: "inherit" });
  await rm(file);
  await writeFile(ready, build.sha256);
  return cache;
}

/** Copies Node's program and license: the service needs nothing else of the build. */
async function stageNode(target, output) {
  const build = await nodeBuild(target);
  const windows = target.startsWith("win32");
  const program = windows ? "node.exe" : "bin/node";
  await mkdir(dirname(join(output, program)), { recursive: true });
  await cp(join(build, program), join(output, program));
  await cp(join(build, "LICENSE"), join(output, "LICENSE"));
  return join(output, program);
}

/** Whether a path under node_modules is one no install reads; a folder left empty by the list goes too. */
export const unusedDependencyFile = (path) =>
  UNUSED_DEPENDENCY_FILES.some(
    (pattern) =>
      minimatch(path, pattern, { dot: true }) ||
      (pattern.endsWith("/**") && minimatch(path, pattern.slice(0, -3), { dot: true }))
  );

/** Copies the npm packages `roots` reach from this checkout's node_modules, and names them. */
async function stagePackages(root, app, lock, roots, platform) {
  const onDisk = new Set();
  for (const path of Object.keys(lock.packages))
    if (path && (await exists(join(root, path)))) onDisk.add(path);
  const packages = dependencyClosure(lock, roots, (path) => onDisk.has(path));
  for (const path of packages)
    await cp(join(root, path), join(app, path), {
      recursive: true,
      verbatimSymlinks: true,
      // Nested packages are copied on their own entry, and only when the closure reaches them.
      filter: (source) => {
        const relative = source.slice(join(root, path).length).replaceAll("\\", "/");
        return (
          !relative.includes("/node_modules/") &&
          !relative.endsWith("/node_modules") &&
          !SKIPPED.test(relative) &&
          !unusedDependencyFile(path + relative) &&
          !(platform === "darwin" && macDependencySource(path + relative))
        );
      }
    });
  return packages;
}

/**
 * Lays out `<output>/node` and `<output>/app` for this machine's platform.
 * Packages come from this checkout's node_modules, which must be a real
 * install for it (a linked one may lack nested packages).
 */
export async function stageApp({
  /** The name in the app folder's package.json. */
  name,
  /** Files, folders and patterns the program reads, kept where they are; `skip` leaves some of them out. */
  files,
  skip = () => false,
  /** Files that go elsewhere in the app folder. */
  placed = [],
  /** The npm packages it imports, from package.json's dependencies; everything they depend on comes along. */
  packages,
  output,
  platform = process.platform,
  arch = process.arch,
  root = process.cwd()
}) {
  if (platform !== process.platform || arch !== process.arch) throw new Error("请在目标平台上打包");
  await rm(output, { recursive: true, force: true });
  const app = join(output, "app");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
  if (lock.version !== pkg.version) throw new Error("package-lock.json 的版本和 package.json 不一致");
  await mkdir(app, { recursive: true });
  for (const pattern of files) {
    const found = /[*{]/.test(pattern) ? await Array.fromAsync(glob(pattern, { cwd: root })) : [pattern];
    if (!found.length || !(await exists(join(root, found[0]))))
      throw new Error(`缺少 ${pattern}，请先运行 npm run build`);
    for (const file of found)
      await cp(join(root, file), join(app, file), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (source) => {
          const path = source.slice(root.length + 1).replaceAll("\\", "/");
          return !SKIPPED.test(path) && !skip(path);
        }
      });
  }
  for (const { from, to } of placed) await cp(join(root, from), join(app, to), { recursive: true });
  // Only what the program needs from package.json: its version, module type and where its updates come from.
  await writeFile(
    join(app, "package.json"),
    JSON.stringify(
      {
        name,
        version: pkg.version,
        private: true,
        type: pkg.type,
        license: pkg.license,
        repository: pkg.repository
      },
      null,
      2
    ) + "\n"
  );
  const staged = await stagePackages(root, app, lock, packages(pkg), platform);
  await stageBrowser(join(app, "chromium"), root, { server: true });
  const node = await stageNode(`${platform}-${arch}`, join(output, "node"));
  return { app, node, packages: staged, version: pkg.version };
}
