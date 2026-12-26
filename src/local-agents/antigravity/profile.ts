// Adapted from T3 Code 450315e7 antigravityAuthSupport.ts and
// Drivers/AntigravitySkills.ts (MIT) and Paseo 41b6cfdc provider.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra).
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathExists } from "../../kit/path-exists.js";
import { isRecord } from "../../kit/is-record.js";
import { linkKind, referenceFile } from "../../platform/copied-files.js";
import { antigravityHookCommand } from "../../platform/local-program-command.js";
import { LocalFailure } from "../launch.js";
import type { LocalTools } from "../tools.js";

const fileLogin = [
  "antigravity-oauth-token",
  "antigravity-oauth-token-unified",
  "antigravity-oauth-token-unified-session",
  "acp_token.json"
];
const storageSettings = new Set([
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_UNIFIED_LOGIN"
]);

// The OS keyring belongs to the user's normal HOME. agy switches to file
// storage for SSH or an explicit override. Leave that choice to the CLI.
export function agyEnvironment(source: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (storageSettings.has(key.toUpperCase())) env[key.toUpperCase()] = value;
    else if (
      !/^(AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_(?:GENAI_|CLOUD_|APPLICATION_CREDENTIALS)|GCLOUD_PROJECT|CLOUDSDK_CORE_PROJECT)/i.test(
        key
      )
    )
      env[key] = value;
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

async function loginReference(source: string, target: string) {
  if (!(await pathExists(source))) return;
  try {
    await referenceFile(source, target);
  } catch (error) {
    if (!["EPERM", "EACCES", "EXDEV", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw error;
    throw new LocalFailure(
      "Antigravity 无法在临时目录使用本机文件登录，请检查临时目录与登录文件是否在同一磁盘并重新检测。"
    );
  }
}

async function inheritIntegrations(root: string, cli: string, home: string) {
  // Only these opt-in customizations. Never share a writable settings file,
  // a trust list, the user's hooks, session databases or installation locks.
  const config = join(home, "config");
  for (const name of ["AGENTS.md", "GEMINI.md"]) {
    const from = join(root, name);
    if (await pathExists(from)) await copyFile(from, join(home, name));
  }
  const entries = [];
  for (const path of [join(root, "config", "skills"), join(cli, "skills")])
    if (await pathExists(path)) entries.push({ path });
  const path = join(root, "config", "skills.json");
  const inherits = (await pathExists(path)) ? [{ path }] : [];
  if (entries.length || inherits.length)
    await writeFile(join(config, "skills.json"), JSON.stringify({ entries, inherits }), { mode: 0o600 });
}

// agy 1.6.4 ignores timeoutSeconds in an ACP server declaration. It honors
// the native setting even with default customizations off. Keep the random
// loopback bearer in the run's private profile only, never in argv or in
// the resumable conversation directory.
async function configureTools(home: string, tools: LocalTools, inheritFrom?: string) {
  let settings: Record<string, unknown> = {};
  const path = inheritFrom && join(inheritFrom, "config", "mcp_config.json");
  if (path && (await pathExists(path))) {
    const text = (await readFile(path, "utf8")).trim();
    // Older releases also create an empty file on first run.
    if (text) {
      const invalid = new LocalFailure(
        "Antigravity 的 mcp_config.json 格式无效，请修正或关闭沿用本机的技能和 MCP。"
      );
      try {
        const parsed: unknown = JSON.parse(text);
        if (!isRecord(parsed) || (parsed.mcpServers != null && !isRecord(parsed.mcpServers))) throw invalid;
        settings = parsed;
      } catch (error) {
        if (error instanceof SyntaxError) throw invalid;
        throw error;
      }
    }
  }
  // A server explicitly selected by this Agent is already sent through
  // ACP. Don't start a second instance from the inherited file.
  const selected = new Set(["formicand", ...tools.servers.map((s) => s.name.toLowerCase())]);
  const inherited = isRecord(settings.mcpServers) ? settings.mcpServers : {};
  const mcpServers = Object.fromEntries(
    Object.entries(inherited).filter(([name]) => !selected.has(name.toLowerCase()))
  );
  mcpServers.formicand = {
    serverUrl: tools.url,
    headers: tools.headers,
    timeoutSeconds: Math.ceil(tools.timeout / 1000)
  };
  await writeFile(join(home, "config", "mcp_config.json"), JSON.stringify({ ...settings, mcpServers }), {
    mode: 0o600
  });
  return Object.keys(mcpServers).filter((name) => name !== "formicand");
}

// In default mode write_file can run without an ACP callback. The hook can
// explain denials to the model. strict still prompts if the hook fails open.
async function configureGuard(home: string, app: string, tools: LocalTools) {
  const config = join(home, "config");
  const connection = join(config, "hook-connection.json");
  const client = fileURLToPath(new URL("./hook-client.js", import.meta.url));
  const command = antigravityHookCommand(process.execPath, client, connection);
  const hook = { type: "command", command, timeout: 30 };
  const hooks = { formicand: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } };
  const save = (path: string, value: unknown) =>
    writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await save(join(app, "settings.json"), { toolPermission: "strict" });
  await save(connection, {
    port: Number(new URL(tools.url).port),
    authorization: tools.headers.Authorization
  });
  await save(join(config, "hooks.json"), hooks);
}

// The replacement backend can clean a killed runner's scratch space using
// its existing process record. Never accept a cleanup path from a session
// file or put an authentication token on the agy command line.
function scratch(directory: string, pid: number) {
  const id = createHash("sha256")
    .update(directory)
    .update("\0" + pid)
    .digest("hex")
    .slice(0, 32);
  return join(tmpdir(), "agy-delegated-" + id);
}
export async function cleanupAgyProfile(directory: string, pid: number) {
  await rm(scratch(directory, pid), { recursive: true, force: true, maxRetries: 3 });
}

/** Even session/new writes config, installation state, summaries, logs and
 * conversation data. A probe and each live process get separate profiles.
 * Only native conversation files survive rework in the Formicand session. */
export async function agyProfile(
  source: NodeJS.ProcessEnv,
  options?: { directory: string; inherit: boolean; full: boolean; tools: LocalTools }
) {
  const defaultRoot = join(source.HOME || source.USERPROFILE || homedir(), ".gemini");
  const root = source.GEMINI_HOME && isAbsolute(source.GEMINI_HOME) ? source.GEMINI_HOME : defaultRoot;
  const cli =
    source.ANTIGRAVITY_HOME && isAbsolute(source.ANTIGRAVITY_HOME)
      ? source.ANTIGRAVITY_HOME
      : join(root, "antigravity-cli");
  const home = options
    ? scratch(options.directory, process.pid)
    : await mkdtemp(join(tmpdir(), "agy-delegated-"));
  if (options) await mkdir(home, { mode: 0o700 });
  const close = () => rm(home, { recursive: true, force: true, maxRetries: 3 });
  try {
    const app = join(home, "antigravity-cli");
    const log = join(home, "agy.log");
    await mkdir(app, { mode: 0o700 });
    const data = options ? join(options.directory, "antigravity") : app;
    let inherited: string[] = [];
    if (options) {
      await mkdir(data, { recursive: true, mode: 0o700 });
      if (!(await lstat(data)).isDirectory())
        throw new LocalFailure("Antigravity 会话目录无效，请检查工作区。");
      for (const name of ["brain", "conversations", "implicit", "media_cas"]) {
        const target = join(data, name);
        await mkdir(target, { recursive: true, mode: 0o700 });
        if (!(await lstat(target)).isDirectory())
          throw new LocalFailure("Antigravity 会话目录无效，请检查工作区。");
        await symlink(target, join(app, name), await linkKind(target, target));
      }
      await mkdir(join(home, "config"), { mode: 0o700 });
      if (options.inherit) await inheritIntegrations(root, cli, home);
      inherited = await configureTools(home, options.tools, options.inherit ? root : undefined);
      if (!options.full) await configureGuard(home, app, options.tools);
    }
    for (const name of fileLogin) await loginReference(join(cli, name), join(app, name));
    const env = agyEnvironment(source);
    env.GEMINI_HOME = home;
    env.ANTIGRAVITY_HOME = app;
    const args = [
      "acp",
      "--gemini-dir",
      home,
      "--app-data-dir",
      "antigravity-cli",
      "--log-file",
      log,
      "--disable-telemetry",
      ...(!options?.inherit ? ["--include-default-customizations=false"] : []),
      ...(options?.full ? ["--dangerously-skip-permissions"] : [])
    ];
    // The standalone usage command can ignore GEMINI_HOME. Never show a
    // different account's limits when the CLI uses a non-default profile.
    const usage = cli === join(defaultRoot, "antigravity-cli");
    return { args, env, home, data, log, close, usage, inherited, full: options?.full === true };
  } catch (error) {
    await close();
    throw error;
  }
}

export type AgyProfile = Awaited<ReturnType<typeof agyProfile>>;
