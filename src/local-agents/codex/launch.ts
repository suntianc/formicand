// T3 Code 450315e7 codexLaunchArgs.ts and CodexAdapter.ts (MIT), adapted for
// one app-server per work item. Never put paths, prompts or MCP secrets on argv.
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { linkKind } from "../../platform/copied-files.js";
import { LocalFailure } from "../launch.js";

export function appServerArgs() {
  return [
    "app-server",
    "-c",
    "thread_unload_delay_secs=0",
    "-c",
    "notify=[]",
    "-c",
    "features.hooks=false",
    "-c",
    "model_reasoning_effort=medium"
  ];
}

// --ignore-user-config belongs to codex exec, not app-server. An empty
// mcp_servers table merges with user entries. Give the CLI a private config
// root instead. Only Codex follows its own file-login link; no copying or
// decoding credentials. The rollout directory survives the temporary home.
export async function codexHome(env: NodeJS.ProcessEnv, inherit: boolean, sessionDirectory?: string) {
  if (inherit) return { env, async close() {} };
  const own = resolve(env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".codex"));
  const root = await mkdtemp(join(tmpdir(), "codex-delegated-"));
  const close = () => rm(root, { recursive: true, force: true, maxRetries: 3 });
  try {
    await symlink(join(own, "auth.json"), join(root, "auth.json"), "file");
    if (sessionDirectory) {
      const sessions = join(sessionDirectory, "codex-sessions");
      await mkdir(sessions, { recursive: true, mode: 0o700 });
      await symlink(sessions, join(root, "sessions"), await linkKind(sessions, sessions));
    }
    return { env: { ...env, CODEX_HOME: root }, close };
  } catch (error) {
    await close();
    if ((error as NodeJS.ErrnoException).code === "EPERM")
      throw new LocalFailure("Codex 无法创建隔离目录的符号链接，请允许创建符号链接或开启沿用本机配置。");
    throw error;
  }
}
