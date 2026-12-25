// T3 Code 450315e7 codexLaunchArgs.ts and CodexAdapter.ts (MIT), adapted for
// one app-server per work item. Never put paths, prompts or MCP secrets on argv.
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathExists } from "../../kit/path-exists.js";
import { linkKind } from "../../platform/copied-files.js";

export function appServerArgs(inherit = true) {
  return [
    "app-server",
    "-c",
    "thread_unload_delay_secs=0",
    "-c",
    "notify=[]",
    "-c",
    "features.hooks=false",
    ...(!inherit
      ? [
          "-c",
          "features.plugins=false",
          "-c",
          "features.apps=false",
          "-c",
          "features.skip_host_skill_discovery=true"
        ]
      : []),
    "-c",
    "model_reasoning_effort=medium"
  ];
}

export interface CodexHome {
  env: NodeJS.ProcessEnv;
  scratch?: string;
  source?: string;
  close(): Promise<void>;
}

// File login can use a private CODEX_HOME. Keyring entries are keyed by home,
// and Windows may forbid file links. In both cases keep Git hooks in our own
// scratch directory and disable personal integrations in the session instead.
export async function codexHome(
  env: NodeJS.ProcessEnv,
  inherit: boolean,
  sessionDirectory?: string
): Promise<CodexHome> {
  if (inherit) return { env, async close() {} };
  const own = resolve(env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".codex"));
  const scratch = await mkdtemp(join(tmpdir(), "codex-delegated-"));
  const close = () => rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  const fallback = { env: { ...env, CODEX_HOME: own }, scratch, close };
  try {
    if (!(await pathExists(join(own, "auth.json")))) return fallback;
    try {
      // Codex replaces auth.json atomically and locks the adjacent auth.lock
      // before refresh. Both links must follow the terminal's current files.
      for (const name of ["auth.json", "auth.lock"])
        await symlink(join(own, name), join(scratch, name), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return fallback;
      throw error;
    }
    if (sessionDirectory) {
      const sessions = join(sessionDirectory, "codex-sessions");
      await mkdir(sessions, { recursive: true, mode: 0o700 });
      await symlink(sessions, join(scratch, "sessions"), await linkKind(sessions, sessions));
    }
    return { env: { ...env, CODEX_HOME: scratch }, scratch, source: own, close };
  } catch (error) {
    await close();
    throw error;
  }
}
