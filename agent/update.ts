import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  constants,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { RequestInputError } from "../src/kit/request-input-error.js";
import {
  installedVersion,
  linuxPaths,
  type LinuxPaths,
  pointCurrent,
  PREVIOUS,
  pruneVersions,
  ROLLED_BACK,
  SERVICE_NAME,
  TRIAL,
  writeLinuxFiles
} from "./linux-install.js";

/**
 * The personal Agent keeps itself current from the GitHub releases that also
 * carry Formicand: it looks for a newer version, downloads this platform's
 * package, accepts it only when it matches the SHA-256 published beside it,
 * and puts it in place the way this install allows:
 *
 * - Linux (installed by scripts/agent-install.sh, run by its systemd user
 *   service): unpack beside the running version, run its self-check, point
 *   `current` at it and `previous` at the running one, and exit; the service
 *   starts the new one. If that keeps failing, systemd gives up and its
 *   rollback service points `current` back (linux-install.ts).
 * - Mac (Formicand Queen.app, its service started by the App): unpack beside
 *   the App, check it is signed by the same certificate and passes its
 *   self-check, exit with UPDATE_EXIT_CODE so the App quits, and swap the
 *   bundles once it has.
 * - Windows (installed by the setup program): run the Agent's own setup
 *   silently, which stops the running copy, replaces it and starts it again.
 *
 * The version being put in place is recorded first; a start that finds it
 * running a lower version records that one as failed, so it is not tried
 * again on its own.
 *
 * Any other copy (a checkout, an ad hoc Mac build, a container) only reports
 * that a newer version exists. Downloads wait for no one; putting a version in
 * place waits until the brain has no turn running, unless the owner asks now.
 */

/** The exit status that tells the Mac App to quit so its bundle can be replaced. */
export const UPDATE_EXIT_CODE = 75;
/** The App inside the Mac update archive; scripts/package-agent-mac.mjs names it. */
export const MAC_APP = "Formicand Queen.app";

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
  | { kind: "linux"; paths: LinuxPaths }
  | { kind: "mac"; bundle: string; requirement: string; appPid: number }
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

/** Whether a link (or file) is there itself, wherever it points. */
async function linked(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The text of a file, or undefined when there is none. */
async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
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
  /** This process's control groups, which name the systemd unit that started it; read from /proc by default. */
  cgroup?: () => Promise<string | undefined>;
  home?: string;
}): Promise<Installation> {
  const { appRoot, platform, env } = options;
  if (platform === "linux") {
    const installed = installedVersion(appRoot);
    if (!installed || !(await present(join(installed.root, "current"))))
      return { kind: "manual", reason: "不是用安装脚本装的" };
    // Only a service its systemd unit restarts comes back after handing over.
    const groups = await (options.cgroup ?? (() => readOptional("/proc/self/cgroup")))();
    if (!groups?.includes(`/${SERVICE_NAME}`))
      return { kind: "manual", reason: "不是由 systemd 用户服务启动的" };
    if (!(await writable(installed.root))) return { kind: "manual", reason: "安装目录不可写" };
    return {
      kind: "linux",
      paths: { ...linuxPaths(env, options.home ?? homedir()), root: installed.root }
    };
  }
  if (platform === "darwin") {
    if (!appRoot.endsWith(".app/Contents/Resources/app"))
      return { kind: "manual", reason: `不是从 ${MAC_APP} 运行的` };
    // The App names itself, so the swap waits for that process and no other.
    const appPid = Number(env.FORMICAND_AGENT_APP_PID);
    if (env.FORMICAND_AGENT_SUPERVISOR !== "app" || !Number.isSafeInteger(appPid) || appPid <= 1)
      return { kind: "manual", reason: `不是由 ${MAC_APP} 启动的` };
    const bundle = resolve(appRoot, "../../..");
    if (bundle.includes("/AppTranslocation/") || bundle.startsWith("/Volumes/"))
      return { kind: "manual", reason: "App 还在下载位置或安装盘里，先拖进“应用程序”" };
    if (!(await writable(bundle)) || !(await writable(dirname(bundle))))
      return { kind: "manual", reason: "App 所在目录不可写" };
    let signature: { stdout: string; stderr: string };
    try {
      signature = await (options.exec ?? run)("/usr/bin/codesign", [
        "--display",
        "--requirements",
        "-",
        bundle
      ]);
    } catch (error) {
      // codesign exits non-zero for an unsigned bundle.
      if (typeof (error as { code?: unknown }).code !== "number") throw error;
      return { kind: "manual", reason: "App 没有签名" };
    }
    const requirement = /^designated => (.+)$/m.exec(`${signature.stdout}\n${signature.stderr}`)?.[1]?.trim();
    // An ad hoc signature names only its own code hash, which no other build can satisfy.
    if (!requirement || requirement.startsWith("cdhash "))
      return { kind: "manual", reason: "App 没有用发版证书签名" };
    return { kind: "mac", bundle, requirement, appPid };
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
 * opens the old App. An App still running after two minutes keeps its
 * bundle: the version is recorded, the staging folder goes, and the old App
 * is opened again once it does quit.
 */
export const MAC_SWAP_SCRIPT = [
  "waited=0",
  'while s=$(ps -o stat= -p "$1" 2>/dev/null) && [ "${s#Z}" = "$s" ]; do',
  "  waited=$((waited + 1))",
  '  if [ "$waited" = 1200 ]; then printf \'%s\\n\' "$6" > "$5"; rm -rf "$3"; fi',
  '  if [ "$waited" -gt 1200 ]; then sleep 5; else sleep 0.1; fi',
  "done",
  'if [ "$waited" -ge 1200 ]; then exec /usr/bin/open "$2"; fi',
  'if mv "$2" "$3/previous.app"; then',
  `  if mv "$3/${MAC_APP}" "$2"; then`,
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
  /** Whether a newer version is downloaded and put in place on its own, when the brain is idle. */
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
  /** Starts a program detached and resolves once it is running; replaced in tests. */
  launch?: (command: string, args: string[]) => Promise<void>;
  /** How long a new Linux version runs before the one it replaced may go. */
  confirmMs?: number;
}

const PREFERENCES = "update.json";
const CONFIRM_MS = 2 * 60_000;
const STALE_TRIAL_MS = 24 * 60 * 60_000;
const PROGRESS_EVERY_MS = 500;
/** A Windows setup that has not replaced this service by then did not work. */
const SETUP_MS = 10 * 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function launchDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", reject);
  });
}

/** Updates for this service; "change" carries the status each time it moves, for the devices following it. */
export class Updater extends EventEmitter<{ change: [UpdateStatus] }> {
  private auto = true;
  private state: UpdateState = "idle";
  private latest: AvailableRelease | undefined;
  private checkedAt: string | undefined;
  private progress: UpdateStatus["progress"];
  private error: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private downloading: { version: string; file: Promise<string> } | undefined;
  private downloaded: { version: string; file: string } | undefined;
  /** Set once a version starts going in place; nothing else is put in place after it. */
  private applying = false;
  /** One-off timers besides the check schedule, cleared on close. */
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly abort = new AbortController();
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetch: typeof fetch;
  private readonly exec: Exec;
  private readonly launch: (command: string, args: string[]) => Promise<void>;
  private readonly releasesUrl: string;
  private closed = false;
  private progressSaidAt = 0;

  constructor(private readonly options: UpdaterOptions) {
    super();
    // Each open event stream is one listener.
    this.setMaxListeners(0);
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetch = options.fetch ?? fetch;
    this.exec = options.exec ?? run;
    this.launch = options.launch ?? launchDetached;
    this.releasesUrl =
      options.releasesUrl ??
      `https://api.github.com/repos/${options.repository.owner}/${options.repository.repo}/releases?per_page=20`;
  }

  private changed() {
    this.emit("change", this.status());
  }

  /** Runs `run` once after `ms` unless the updater has closed by then. */
  private later(run: () => void, ms: number) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) run();
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  private get updates() {
    return join(this.options.home, "updates");
  }

  private get failedFile() {
    return join(this.updates, "failed");
  }

  /** The version being put in place, written before handing over. */
  private get attemptFile() {
    return join(this.updates, "attempt");
  }

  /**
   * Reads the owner's setting, settles what an earlier update left (its
   * outcome and leftovers) and, for an install that can replace itself,
   * starts checking.
   */
  async open(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(join(this.options.home, PREFERENCES), "utf8")) as {
        auto?: unknown;
      };
      this.auto = saved.auto !== false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    const installation = this.options.installation;
    // Checking goes ahead whatever the steps below run into.
    if (installation.kind !== "manual" && this.releasesUrl) this.schedule(FIRST_CHECK_MS);
    try {
      await this.settleAttempt();
      await this.clearLeftovers();
      // A version may change the units and scripts setup wrote; an update brings those changes too.
      if (installation.kind === "linux" && (await writeLinuxFiles(installation.paths)))
        await this.exec("systemctl", ["--user", "daemon-reload"]);
    } catch (error) {
      this.error = `更新的准备工作出错：${errorText(error)}`;
      this.changed();
      throw error;
    }
  }

  /** A version recorded as going in place that this copy is not running, or that Linux rolled back, failed. */
  private async settleAttempt() {
    const attempt = (await readOptional(this.attemptFile))?.trim();
    if (attempt) {
      if ((compareVersions(this.options.version, attempt) ?? 0) < 0)
        await this.recordFailure(attempt, `上次更新到 ${attempt} 没有成功，已留在 ${this.options.version}`);
      await rm(this.attemptFile, { force: true });
    }
    const installation = this.options.installation;
    if (installation.kind !== "linux") return;
    const root = installation.paths.root;
    const rolledBack = (await readOptional(join(root, ROLLED_BACK)))?.trim();
    if (rolledBack) {
      await this.recordFailure(rolledBack, `新版本 ${rolledBack} 起不来，已退回 ${this.options.version}`);
      await rm(join(root, ROLLED_BACK), { force: true });
    }
    // A new version that has run for two minutes in one go no longer needs the way back.
    const previous = join(root, PREVIOUS);
    if (!(await linked(previous))) return;
    const confirm = async () => {
      await rm(previous, { force: true });
      await rm(join(root, TRIAL), { force: true });
    };
    const since = Date.parse((await readOptional(join(root, TRIAL)))?.trim() ?? "");
    if (Number.isNaN(since)) await writeFile(join(root, TRIAL), `${new Date().toISOString()}\n`);
    // A way back to a version that is gone, or one kept for a day, is no way back.
    if (!(await present(previous)) || Date.now() - since > STALE_TRIAL_MS) {
      await confirm();
      return;
    }
    this.later(() => {
      confirm().catch((error: unknown) => {
        console.error(`[update] 清除退回记录失败：${errorText(error)}`);
      });
    }, this.options.confirmMs ?? CONFIRM_MS);
  }

  private async recordFailure(version: string, message: string) {
    console.error(`[update] ${message}`);
    this.state = "failed";
    this.error = message;
    this.changed();
    await mkdir(this.updates, { recursive: true, mode: 0o700 });
    await writeFile(this.failedFile, `${version}\n`);
  }

  private async clearLeftovers() {
    const installation = this.options.installation;
    if (installation.kind === "linux") {
      // Unfinished unpacks only; the version this one replaced stays for going back.
      const versions = await readdir(join(installation.paths.root, "versions"));
      await pruneVersions(
        installation.paths.root,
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
    if (this.closed || this.applying) return;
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
    this.changed();
    return this.status();
  }

  private lookupOnce(): Promise<void> {
    if (!this.releasesUrl) throw new RequestInputError("这个服务关掉了检查更新");
    this.checking ??= this.lookup().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /** Looks for a newer release; with automatic updates on, downloads it and puts it in place when the brain is idle. */
  async check(): Promise<UpdateStatus> {
    await this.lookupOnce();
    const latest = this.latest;
    if (
      latest?.package &&
      this.auto &&
      !this.applying &&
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
    this.changed();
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
      this.changed();
    } catch (error) {
      if (this.state === "checking") this.state = "failed";
      this.error = `检查更新失败：${errorText(error)}`;
      this.changed();
      throw error;
    }
  }

  private async failedBefore(version: string): Promise<boolean> {
    return (await readOptional(this.failedFile))?.trim() === version;
  }

  /** Puts the newest version in place now, whatever the brain is doing; the owner asked for it. */
  async install(): Promise<UpdateStatus> {
    if (this.applying) return this.status();
    await this.lookupOnce();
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
    // Answer the request before the service goes away.
    this.startApply(latest.version, file, 200);
    return this.status();
  }

  /** The package of a release, downloaded once; a download of another version finishes first. */
  private async download(release: AvailableRelease): Promise<string> {
    for (;;) {
      if (this.downloaded?.version === release.version) return this.downloaded.file;
      if (this.downloading?.version === release.version) return this.downloading.file;
      if (!this.downloading) break;
      await Promise.allSettled([this.downloading.file]);
    }
    const file = this.fetchPackage(release);
    const entry = { version: release.version, file };
    this.downloading = entry;
    try {
      return await file;
    } finally {
      if (this.downloading === entry) this.downloading = undefined;
    }
  }

  private async fetchPackage(release: AvailableRelease): Promise<string> {
    const pkg = release.package;
    if (!pkg) throw new Error(`${release.version} 没有这个系统的更新包`);
    this.downloaded = undefined;
    this.state = "downloading";
    this.progress = { received: 0 };
    this.changed();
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
        if (![pkg.name, "failed", "attempt"].includes(name))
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
          // Often enough for a progress bar, not for every chunk.
          if (Date.now() - this.progressSaidAt >= PROGRESS_EVERY_MS) {
            this.progressSaidAt = Date.now();
            this.changed();
          }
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
      this.changed();
      throw error;
    }
  }

  private finishDownload(release: AvailableRelease, file: string): string {
    this.downloaded = { version: release.version, file };
    if (!this.applying) this.state = "ready";
    this.progress = undefined;
    this.error = undefined;
    this.changed();
    return file;
  }

  /** Puts the downloaded version in place once the brain has no turn running. */
  private whenIdle() {
    if (this.applying) return;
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
    this.startApply(ready.version, ready.file, 0);
  }

  /** The one place a version starts going in place; later requests see it under way. */
  private startApply(version: string, file: string, delayMs: number) {
    if (this.applying) return;
    this.applying = true;
    this.state = "installing";
    this.changed();
    clearTimeout(this.timer);
    this.later(() => {
      this.apply(version, file).catch((error: unknown) => {
        this.fail(version, error);
      });
    }, delayMs);
  }

  private fail(version: string, error: unknown) {
    this.applying = false;
    // Not tried again on its own; the owner can still ask for it.
    Promise.all([
      this.recordFailure(version, `换上 ${version} 失败：${errorText(error)}`),
      rm(this.attemptFile, { force: true })
    ]).catch((record: unknown) => {
      console.error(`[update] 记录失败的版本时出错：${errorText(record)}`);
    });
    this.schedule(CHECK_EVERY_MS);
  }

  /** Runs a version's own command line once, before anything switches to it; it must answer with its version. */
  private async selfCheck(node: string, appRoot: string, version: string) {
    const { stdout } = await this.exec(node, [join(appRoot, "dist/agent/cli.js"), "self-check"]);
    if (stdout.trim() !== version) throw new Error(`新版本自检没有通过（${stdout.trim() || "没有输出"}）`);
  }

  private async recordAttempt(version: string) {
    await mkdir(this.updates, { recursive: true, mode: 0o700 });
    await writeFile(this.attemptFile, `${version}\n`);
  }

  private async apply(version: string, file: string) {
    const installation = this.options.installation;
    if (installation.kind === "linux") {
      const root = installation.paths.root;
      const versions = join(root, "versions");
      const partial = join(versions, `.${version}.partial`);
      await rm(partial, { recursive: true, force: true });
      await mkdir(partial, { recursive: true });
      await this.exec("tar", ["-xzf", file, "-C", partial]);
      await this.checkVersion(join(partial, "app/package.json"), version);
      await rm(join(versions, version), { recursive: true, force: true });
      await rename(partial, join(versions, version));
      await this.selfCheck(join(versions, version, "node/bin/node"), join(versions, version, "app"), version);
      const running = basename(await readlink(join(root, "current")));
      await this.recordAttempt(version);
      // The way back if the new version keeps failing to start; see linux-install.ts.
      await rm(join(root, TRIAL), { force: true });
      await pointCurrent(root, running, PREVIOUS);
      await pointCurrent(root, version);
      // The new version and the one it replaces; older ones go.
      await pruneVersions(root, [version, running]);
      await rm(file, { force: true });
      console.log(`[update] 已换上 ${version}，服务重启`);
      this.options.restart(0);
    } else if (installation.kind === "mac") {
      // The App that started this service must still be the one to quit.
      if (process.ppid !== installation.appPid) throw new Error("拉起服务的 App 已经不在了");
      const stage = await mkdtemp(join(dirname(installation.bundle), MAC_STAGE_PREFIX));
      try {
        await this.exec("/usr/bin/ditto", ["-x", "-k", file, stage]);
        const next = join(stage, MAC_APP);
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
        await this.selfCheck(
          join(next, "Contents/Resources/node/bin/node"),
          join(next, "Contents/Resources/app"),
          version
        );
        await this.recordAttempt(version);
        await this.launch("/bin/sh", [
          "-c",
          MAC_SWAP_SCRIPT,
          "formicand-agent-update",
          String(installation.appPid),
          installation.bundle,
          stage,
          file,
          this.failedFile,
          version
        ]);
      } catch (error) {
        await rm(stage, { recursive: true, force: true });
        throw error;
      }
      console.log(`[update] 已准备好 ${version}，App 退出后换上`);
      this.options.restart(UPDATE_EXIT_CODE);
    } else if (installation.kind === "windows") {
      await this.recordAttempt(version);
      // The setup program stops this service and its tray program, replaces them and starts the tray again.
      await this.launch(file, ["/S"]);
      console.log(`[update] 正在安装 ${version}`);
      this.later(() => {
        this.fail(version, new Error("安装程序没有完成"));
      }, SETUP_MS);
    }
  }

  private async checkVersion(packageJson: string, version: string) {
    const pkg = JSON.parse(await readFile(packageJson, "utf8")) as { version?: unknown };
    if (pkg.version !== version) throw new Error("更新包里的版本不对");
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.abort.abort();
  }
}
