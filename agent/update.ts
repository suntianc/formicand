import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { RequestInputError } from "../src/kit/request-input-error.js";
import { installedVersion, pointCurrent, pruneVersions } from "./linux-install.js";

/**
 * The personal Agent keeps itself current from the GitHub releases that also
 * carry Formicand: it looks for a newer version, downloads this platform's
 * package, accepts it only when it matches the SHA-256 published beside it,
 * and puts it in place the way this install allows:
 *
 * - Linux (installed by scripts/agent-install.sh, run by its systemd user
 *   service): unpack beside the running version, point `current` at it and
 *   exit; the service starts the new one.
 * - Mac (Formicand Agent.app, its service started by the App): unpack beside
 *   the App, check it is signed by the same certificate, exit with
 *   UPDATE_EXIT_CODE so the App quits, and swap the bundles once it has.
 * - Windows (installed by the setup program): run the Agent's own setup
 *   silently, which stops the running copy, replaces it and starts it again.
 *
 * Any other copy (a checkout, an ad hoc Mac build, a container) only reports
 * that a newer version exists. Downloads wait for no one; putting a version in
 * place waits until the brain has no turn running, unless the owner asks now.
 */

/** The exit status that tells Formicand Agent.app to quit so its bundle can be replaced. */
export const UPDATE_EXIT_CODE = 75;

const FIRST_CHECK_MS = 60_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
const IDLE_RETRY_MS = 60_000;
const STALL_MS = 60_000;
const MAC_STAGE_PREFIX = ".formicand-agent-update-";

const exec = promisify(execFile);

/** The package each platform's updates come in, named the same in every release. */
export function agentPackageName(
  version: string,
  platform: NodeJS.Platform,
  arch: string
): string | undefined {
  if (platform === "darwin" && arch === "arm64") return `formicand-agent-${version}-mac-arm64.zip`;
  if (platform === "win32" && arch === "x64") return `formicand-agent-${version}-win-x64-setup.exe`;
  if (platform === "linux" && (arch === "x64" || arch === "arm64"))
    return `formicand-agent-${version}-linux-${arch}.tar.gz`;
  return undefined;
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Semantic version order, as the desktop App's updates compare release tags; null when either is not a version. */
export function compareVersions(left: string, right: string): number | null {
  const a = VERSION.exec(left);
  const b = VERSION.exec(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference) return Math.sign(difference);
  }
  if (!a[4] || !b[4]) return a[4] ? -1 : b[4] ? 1 : 0;
  const x = a[4].split(".");
  const y = b[4].split(".");
  for (let index = 0; ; index += 1) {
    if (index >= x.length) return index >= y.length ? 0 : -1;
    if (index >= y.length) return 1;
    const [p, q] = [x[index], y[index]];
    const numeric = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (numeric[0] && numeric[1]) {
      const difference = Number(p) - Number(q);
      if (difference) return Math.sign(difference);
    } else if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
}

export interface Repository {
  owner: string;
  repo: string;
}

/** The GitHub repository a package.json names. */
export function githubRepository(pkg: { repository?: string | { url?: string } }): Repository {
  const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url ?? "");
  if (!match?.[1] || !match[2]) throw new Error("package.json 缺少 GitHub 仓库地址，无法检查更新");
  return { owner: match[1], repo: match[2] };
}

export interface UpdatePackage {
  name: string;
  url: string;
  checksumUrl: string;
}

export interface AvailableRelease {
  version: string;
  page: string;
  /** This platform's package, when the release has one. */
  package?: UpdatePackage;
}

interface GithubRelease {
  draft?: unknown;
  tag_name?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

/**
 * The newest published release above `current`, preferring the newest that
 * has this platform's package and its checksum, both from that release's own
 * downloads. Prereleases count, as they do for the desktop App.
 */
export function newestRelease(
  releases: unknown,
  options: { current: string; repository: Repository; packageName: (version: string) => string | undefined }
): AvailableRelease | undefined {
  if (!Array.isArray(releases)) throw new Error("GitHub 返回的版本列表无法识别");
  const { owner, repo } = options.repository;
  let withPackage: AvailableRelease | undefined;
  let newest: AvailableRelease | undefined;
  for (const release of releases as GithubRelease[]) {
    if (release.draft !== false || typeof release.tag_name !== "string") continue;
    const tag = release.tag_name;
    const version = tag.replace(/^v/, "");
    if ((compareVersions(version, options.current) ?? 0) <= 0) continue;
    const page = `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`;
    if (release.html_url !== page) continue;
    const found: AvailableRelease = { version, page };
    const name = options.packageName(version);
    const prefix = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/`;
    const asset = (file: string) =>
      Array.isArray(release.assets) &&
      (release.assets as { name?: unknown; browser_download_url?: unknown }[]).some(
        (item) => item.name === file && item.browser_download_url === prefix + file
      );
    if (name && asset(name) && asset(`${name}.sha256`))
      found.package = { name, url: prefix + name, checksumUrl: `${prefix + name}.sha256` };
    if (!newest || (compareVersions(version, newest.version) ?? 0) > 0) newest = found;
    if (found.package && (!withPackage || (compareVersions(version, withPackage.version) ?? 0) > 0))
      withPackage = found;
  }
  return withPackage ?? newest;
}

/** How this copy can put a new version in place, or why it cannot. */
export type Installation =
  | { kind: "linux"; root: string }
  | { kind: "mac"; bundle: string; requirement: string }
  | { kind: "windows"; root: string }
  | { kind: "manual"; reason: string };

async function writable(path: string): Promise<boolean> {
  try {
    await access(path, constants.W_OK);
    return true;
  } catch (error) {
    if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function present(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export type Exec = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const run: Exec = (command, args) => exec(command, args, { maxBuffer: 4 * 1024 * 1024 });

/** Works out from where the service runs, and who started it, whether it can replace itself. */
export async function detectInstallation(options: {
  appRoot: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exec?: Exec;
}): Promise<Installation> {
  const { appRoot, platform, env } = options;
  if (platform === "linux") {
    const installed = installedVersion(appRoot);
    if (!installed || !(await present(join(installed.root, "current"))))
      return { kind: "manual", reason: "不是用安装脚本装的" };
    // Only a service its systemd unit restarts comes back after handing over.
    if (!env.INVOCATION_ID) return { kind: "manual", reason: "不是由 systemd 用户服务启动的" };
    if (!(await writable(installed.root))) return { kind: "manual", reason: "安装目录不可写" };
    return { kind: "linux", root: installed.root };
  }
  if (platform === "darwin") {
    if (!appRoot.endsWith(".app/Contents/Resources/app"))
      return { kind: "manual", reason: "不是从 Formicand Agent.app 运行的" };
    if (env.FORMICAND_AGENT_SUPERVISOR !== "app")
      return { kind: "manual", reason: "不是由 Formicand Agent.app 启动的" };
    const bundle = resolve(appRoot, "../../..");
    if (bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/"))
      return { kind: "manual", reason: "App 还在下载位置或安装盘里，先拖进“应用程序”" };
    if (!(await writable(bundle)) || !(await writable(dirname(bundle))))
      return { kind: "manual", reason: "App 所在目录不可写" };
    const { stdout, stderr } = await (options.exec ?? run)("/usr/bin/codesign", [
      "--display",
      "--requirements",
      "-",
      bundle
    ]);
    const requirement = /^designated => (.+)$/m.exec(`${stdout}\n${stderr}`)?.[1]?.trim();
    // An ad hoc signature names only its own code hash, which no other build can satisfy.
    if (!requirement || requirement.startsWith("cdhash "))
      return { kind: "manual", reason: "App 没有用发版证书签名" };
    return { kind: "mac", bundle, requirement };
  }
  if (platform === "win32") {
    const root = dirname(appRoot);
    if (
      basename(appRoot) !== "app" ||
      !(await present(join(root, "node", "node.exe"))) ||
      !(await present(join(root, "Uninstall Formicand Agent.exe")))
    )
      return { kind: "manual", reason: "不是用安装程序装的" };
    return { kind: "windows", root };
  }
  return { kind: "manual", reason: "这个系统没有自动更新" };
}

/**
 * Runs detached once the service has exited ($1 the App's pid, $2 the App,
 * $3 the staging folder, $4 the archive, $5 the failure record, $6 the
 * version): waits for the App to quit, swaps the bundles by rename and opens
 * the new App, which starts the new service. If the swap fails it puts the
 * old App back, records the version so it is not tried again on its own, and
 * opens the old App.
 */
export const MAC_SWAP_SCRIPT = [
  'while s=$(ps -o stat= -p "$1" 2>/dev/null) && [ "${s#Z}" = "$s" ]; do sleep 0.1; done',
  'if mv "$2" "$3/previous.app"; then',
  '  if mv "$3/Formicand Agent.app" "$2"; then',
  '    rm -f "$4"',
  '    /usr/bin/open "$2"',
  '    exec rm -rf "$3"',
  "  fi",
  '  mv "$3/previous.app" "$2"',
  "fi",
  'printf \'%s\\n\' "$6" > "$5"',
  'if [ -d "$2" ]; then rm -rf "$3"; fi',
  'exec /usr/bin/open "$2"'
].join("\n");

export type UpdateState = "idle" | "checking" | "downloading" | "ready" | "installing" | "failed";

export interface UpdateStatus {
  current: string;
  /** Whether a downloaded version goes in place on its own when the brain is idle. */
  auto: boolean;
  /** Whether this copy can replace itself; otherwise only a newer version is reported. */
  automatic: boolean;
  /** Why it cannot, when it cannot. */
  reason?: string;
  state: UpdateState;
  latest?: { version: string; page: string };
  checkedAt?: string;
  progress?: { received: number; total?: number };
  error?: string;
}

export interface UpdaterOptions {
  home: string;
  version: string;
  repository: Repository;
  installation: Installation;
  platform?: NodeJS.Platform;
  arch?: string;
  /** The releases list; empty turns checking off. */
  releasesUrl?: string;
  fetch?: typeof fetch;
  exec?: Exec;
  /** Whether the brain is between turns, so a restart interrupts nothing. */
  idle: () => boolean;
  /** Ends the service with this exit status; its supervisor takes over from there. */
  restart: (code: number) => void;
  /** Starts the next version's program detached; replaced in tests. */
  launch?: (command: string, args: string[]) => void;
}

const PREFERENCES = "update.json";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function launchDetached(command: string, args: string[]) {
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", (error) => {
    console.error(`[update] 没能启动 ${basename(command)}：${error.message}`);
  });
  child.unref();
}

export class Updater {
  private auto = true;
  private state: UpdateState = "idle";
  private latest: AvailableRelease | undefined;
  private checkedAt: string | undefined;
  private progress: UpdateStatus["progress"];
  private error: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private downloading: Promise<string> | undefined;
  private downloaded: { version: string; file: string } | undefined;
  private readonly abort = new AbortController();
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetch: typeof fetch;
  private readonly exec: Exec;
  private readonly launch: (command: string, args: string[]) => void;
  private readonly releasesUrl: string;
  private closed = false;

  constructor(private readonly options: UpdaterOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetch = options.fetch ?? fetch;
    this.exec = options.exec ?? run;
    this.launch = options.launch ?? launchDetached;
    this.releasesUrl =
      options.releasesUrl ??
      `https://api.github.com/repos/${options.repository.owner}/${options.repository.repo}/releases?per_page=20`;
  }

  private get updates() {
    return join(this.options.home, "updates");
  }

  private get failedFile() {
    return join(this.updates, "failed");
  }

  /** Reads the owner's setting, clears what an earlier update left and, for an install that can replace itself, starts checking. */
  async open(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(join(this.options.home, PREFERENCES), "utf8")) as {
        auto?: unknown;
      };
      this.auto = saved.auto !== false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await this.clearLeftovers();
    if (this.options.installation.kind !== "manual" && this.releasesUrl) this.schedule(FIRST_CHECK_MS);
  }

  private async clearLeftovers() {
    const installation = this.options.installation;
    if (installation.kind === "linux") {
      // Unfinished unpacks only; the version this one replaced stays for going back.
      const versions = await readdir(join(installation.root, "versions"));
      await pruneVersions(
        installation.root,
        versions.filter((name) => !name.startsWith("."))
      );
    } else if (installation.kind === "mac") {
      const folder = dirname(installation.bundle);
      for (const name of await readdir(folder))
        if (name.startsWith(MAC_STAGE_PREFIX)) await rm(join(folder, name), { recursive: true, force: true });
    }
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      this.check().then(
        () => this.schedule(CHECK_EVERY_MS),
        (error: unknown) => {
          console.error(`[update] 检查更新失败：${errorText(error)}`);
          this.schedule(CHECK_EVERY_MS);
        }
      );
    }, ms);
    this.timer.unref();
  }

  status(): UpdateStatus {
    const installation = this.options.installation;
    return {
      current: this.options.version,
      auto: this.auto,
      automatic: installation.kind !== "manual",
      ...(installation.kind === "manual" ? { reason: installation.reason } : {}),
      state: this.state,
      ...(this.latest ? { latest: { version: this.latest.version, page: this.latest.page } } : {}),
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.progress ? { progress: this.progress } : {}),
      ...(this.error ? { error: this.error } : {})
    };
  }

  async setAuto(auto: boolean): Promise<UpdateStatus> {
    this.auto = auto;
    await mkdir(this.options.home, { recursive: true, mode: 0o700 });
    await writeFile(join(this.options.home, PREFERENCES), `${JSON.stringify({ auto }, null, 2)}\n`);
    if (auto && this.downloaded) this.whenIdle();
    return this.status();
  }

  /** Looks for a newer release; with automatic updates on, downloads it and puts it in place when the brain is idle. */
  async check(): Promise<UpdateStatus> {
    if (!this.releasesUrl) throw new RequestInputError("这个服务关掉了检查更新");
    this.checking ??= this.lookup().finally(() => {
      this.checking = undefined;
    });
    await this.checking;
    const latest = this.latest;
    if (
      latest?.package &&
      this.auto &&
      this.options.installation.kind !== "manual" &&
      !(await this.failedBefore(latest.version))
    )
      this.download(latest).then(
        () => {
          this.whenIdle();
        },
        (error: unknown) => {
          console.error(`[update] 下载 ${latest.version} 失败：${errorText(error)}`);
        }
      );
    return this.status();
  }

  private async lookup() {
    if (this.state === "idle" || this.state === "failed") this.state = "checking";
    try {
      const response = await this.fetch(this.releasesUrl, {
        headers: { accept: "application/vnd.github+json" },
        redirect: "error",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15_000)])
      });
      if (!response.ok) throw new Error(`GitHub 返回 ${String(response.status)}`);
      this.latest = newestRelease(await response.json(), {
        current: this.options.version,
        repository: this.options.repository,
        packageName: (version) => agentPackageName(version, this.platform, this.arch)
      });
      this.checkedAt = new Date().toISOString();
      this.error = undefined;
      if (this.state === "checking") this.state = "idle";
    } catch (error) {
      if (this.state === "checking") this.state = "failed";
      this.error = `检查更新失败：${errorText(error)}`;
      throw error;
    }
  }

  private async failedBefore(version: string): Promise<boolean> {
    try {
      return (await readFile(this.failedFile, "utf8")).trim() === version;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Puts the newest version in place now, whatever the brain is doing; the owner asked for it. */
  async install(): Promise<UpdateStatus> {
    await this.check();
    const latest = this.latest;
    if (!latest) return this.status();
    const installation = this.options.installation;
    if (installation.kind === "manual")
      throw new RequestInputError(
        `这个副本不能自己更新（${installation.reason}），请到发布页下载 ${latest.version}：${latest.page}`
      );
    if (!latest.package)
      throw new RequestInputError(`${latest.version} 没有这个系统的更新包，请到发布页查看：${latest.page}`);
    await rm(this.failedFile, { force: true });
    const file = await this.download(latest);
    this.state = "installing";
    // Answer the request before the service goes away.
    setTimeout(() => {
      this.apply(latest.version, file).catch((error: unknown) => {
        this.fail(latest.version, error);
      });
    }, 200).unref();
    return this.status();
  }

  private download(release: AvailableRelease): Promise<string> {
    if (this.downloaded?.version === release.version) return Promise.resolve(this.downloaded.file);
    this.downloading ??= this.fetchPackage(release).finally(() => {
      this.downloading = undefined;
    });
    return this.downloading;
  }

  private async fetchPackage(release: AvailableRelease): Promise<string> {
    const pkg = release.package;
    if (!pkg) throw new Error(`${release.version} 没有这个系统的更新包`);
    this.state = "downloading";
    this.progress = { received: 0 };
    try {
      const listed = await this.fetch(pkg.checksumUrl, {
        redirect: "follow",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)])
      });
      if (!listed.ok) throw new Error(`下载校验值时 GitHub 返回 ${String(listed.status)}`);
      const expected = /^([a-f0-9]{64})[ \t]+\*?([^\r\n]+?)\s*$/i.exec(await listed.text());
      if (expected?.[2] !== pkg.name) throw new Error("校验值文件没有写这个更新包");
      const digest = expected[1].toLowerCase();
      await mkdir(this.updates, { recursive: true, mode: 0o700 });
      for (const name of await readdir(this.updates))
        if (name !== pkg.name && name !== "failed")
          await rm(join(this.updates, name), { recursive: true, force: true });
      const file = join(this.updates, pkg.name);
      if ((await present(file)) && (await sha256File(file)) === digest)
        return this.finishDownload(release, file);
      const partial = `${file}.partial`;
      // A body that stops arriving is given up on.
      const stalled = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stalled.abort(new Error("下载停住了"));
        }, STALL_MS);
      };
      try {
        alive();
        const response = await this.fetch(pkg.url, {
          redirect: "follow",
          signal: AbortSignal.any([this.abort.signal, stalled.signal])
        });
        if (!response.ok || !response.body)
          throw new Error(`下载更新包时 GitHub 返回 ${String(response.status)}`);
        const total = Number(response.headers.get("content-length")) || undefined;
        const hash = createHash("sha256");
        let received = 0;
        const progress = (value: number) => {
          this.progress = total ? { received: value, total } : { received: value };
        };
        await pipeline(
          Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
          async function* (source: AsyncIterable<Buffer>) {
            for await (const chunk of source) {
              alive();
              hash.update(chunk);
              received += chunk.length;
              progress(received);
              yield chunk;
            }
          },
          createWriteStream(partial, { mode: 0o600 })
        );
        if (hash.digest("hex") !== digest) throw new Error("下载的更新包和发布页的 SHA-256 不一致");
        await rename(partial, file);
      } finally {
        clearTimeout(timer);
        await rm(partial, { force: true });
      }
      return this.finishDownload(release, file);
    } catch (error) {
      this.state = "failed";
      this.progress = undefined;
      this.error = `下载更新失败：${errorText(error)}`;
      throw error;
    }
  }

  private finishDownload(release: AvailableRelease, file: string): string {
    this.downloaded = { version: release.version, file };
    this.state = "ready";
    this.progress = undefined;
    this.error = undefined;
    return file;
  }

  /** Puts the downloaded version in place once the brain has no turn running. */
  private whenIdle() {
    clearTimeout(this.timer);
    const ready = this.downloaded;
    if (this.closed || !ready || !this.auto || this.state !== "ready") {
      this.schedule(CHECK_EVERY_MS);
      return;
    }
    if (!this.options.idle()) {
      this.timer = setTimeout(() => {
        this.whenIdle();
      }, IDLE_RETRY_MS);
      this.timer.unref();
      return;
    }
    this.state = "installing";
    this.apply(ready.version, ready.file).catch((error: unknown) => {
      this.fail(ready.version, error);
    });
  }

  private fail(version: string, error: unknown) {
    console.error(`[update] 换上 ${version} 失败：${errorText(error)}`);
    this.state = "failed";
    this.error = `换上 ${version} 失败：${errorText(error)}`;
    // Not tried again on its own; the owner can still ask for it.
    mkdir(this.updates, { recursive: true })
      .then(() => writeFile(this.failedFile, `${version}\n`))
      .catch((record: unknown) => {
        console.error(`[update] 记录失败的版本时出错：${errorText(record)}`);
      });
    this.schedule(CHECK_EVERY_MS);
  }

  private async apply(version: string, file: string) {
    const installation = this.options.installation;
    if (installation.kind === "linux") {
      const versions = join(installation.root, "versions");
      const partial = join(versions, `.${version}.partial`);
      await rm(partial, { recursive: true, force: true });
      await mkdir(partial, { recursive: true });
      await this.exec("tar", ["-xzf", file, "-C", partial]);
      await this.checkVersion(join(partial, "app/package.json"), version);
      await rm(join(versions, version), { recursive: true, force: true });
      await rename(partial, join(versions, version));
      const running = basename(await readlink(join(installation.root, "current")));
      await pointCurrent(installation.root, version);
      // The new version and the one it replaces; older ones go.
      await pruneVersions(installation.root, [version, running]);
      await rm(file, { force: true });
      console.log(`[update] 已换上 ${version}，服务重启`);
      this.options.restart(0);
    } else if (installation.kind === "mac") {
      const stage = await mkdtemp(join(dirname(installation.bundle), MAC_STAGE_PREFIX));
      try {
        await this.exec("/usr/bin/ditto", ["-x", "-k", file, stage]);
        const next = join(stage, "Formicand Agent.app");
        await this.exec("/usr/bin/codesign", [
          "--verify",
          "--deep",
          "--strict",
          `-R=${installation.requirement}`,
          next
        ]);
        const { stdout } = await this.exec("/usr/bin/plutil", [
          "-extract",
          "CFBundleVersion",
          "raw",
          "-o",
          "-",
          join(next, "Contents/Info.plist")
        ]);
        if (stdout.trim() !== version) throw new Error("更新包里的版本不对");
      } catch (error) {
        await rm(stage, { recursive: true, force: true });
        throw error;
      }
      this.launch("/bin/sh", [
        "-c",
        MAC_SWAP_SCRIPT,
        "formicand-agent-update",
        String(process.ppid),
        installation.bundle,
        stage,
        file,
        this.failedFile,
        version
      ]);
      console.log(`[update] 已准备好 ${version}，App 退出后换上`);
      this.options.restart(UPDATE_EXIT_CODE);
    } else if (installation.kind === "windows") {
      // The setup program stops this service and its tray program, replaces them and starts the tray again.
      this.launch(file, ["/S"]);
      console.log(`[update] 正在安装 ${version}`);
    }
  }

  private async checkVersion(packageJson: string, version: string) {
    const pkg = JSON.parse(await readFile(packageJson, "utf8")) as { version?: unknown };
    if (pkg.version !== version) throw new Error("更新包里的版本不对");
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.abort.abort();
  }
}
