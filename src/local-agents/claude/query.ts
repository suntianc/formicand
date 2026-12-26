// Port of the process transport in Paseo 41b6cfdc providers/claude/query.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra). Formicand owns the
// process group and the Windows job, so no daemon launch wrappers or detached children.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeSdkExecutable } from "../../platform/local-program-executable.js";
import { stopLocalCommands } from "../../platform/local-program-owner.js";
import { localRunEnvironment } from "../environment.js";
import { LocalFailure } from "../launch.js";
import { claudeError } from "./errors.js";

export async function openClaude(
  prompt: AsyncIterable<SDKUserMessage>,
  executable: string,
  environment: NodeJS.ProcessEnv,
  options: Options
) {
  const binary = await claudeSdkExecutable(executable);
  if (/\.(cmd|bat)$/i.test(binary))
    throw new LocalFailure("请在设置中选择 Claude 的可执行文件，或更新本机 Claude。");
  let child: ChildProcessWithoutNullStreams | undefined;
  let stderr = "";
  const session = query({
    prompt,
    options: {
      ...options,
      pathToClaudeCodeExecutable: binary,
      env: environment,
      spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
        // Preserve the SDK's own entrypoint and version. The parent may itself be Claude.
        const clean = localRunEnvironment(env, environment.PATH ?? "");
        const target = spawn(command, args, {
          cwd,
          signal,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...clean,
            CLAUDE_AGENT_SDK_VERSION: env.CLAUDE_AGENT_SDK_VERSION,
            CLAUDE_CODE_ENTRYPOINT: environment.CLAUDE_CODE_ENTRYPOINT ?? env.CLAUDE_CODE_ENTRYPOINT,
            // Opt in after dropping the parent session's CLAUDE_CODE_* variables (as in Paseo).
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
            CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
            CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1"
          }
        });
        child = target;
        target.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-4096);
        });
        return target;
      }
    }
  });
  return {
    session,
    error(error: unknown, model: string) {
      return claudeError((error instanceof Error ? error.message : "") + "\n" + stderr, model);
    },
    async close() {
      stopLocalCommands();
      session.close();
      const target = child;
      if (!target) return;
      const exited = () => target.exitCode !== null || target.signalCode !== null;
      if (exited()) return;
      // Allow EOF and login refresh to finish, but never wait indefinitely for an
      // uncooperative client or its descendants to close inherited pipe descriptors.
      await Promise.race([new Promise<void>((done) => target.once("exit", () => done())), delay(750)]);
      if (!exited()) target.kill("SIGKILL");
      target.stdin.destroy();
      target.stdout.destroy();
      target.stderr.destroy();
    }
  };
}
