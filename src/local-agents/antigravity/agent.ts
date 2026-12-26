// Process and session ownership adapted from Paseo 41b6cfdc providers/acp-agent.ts
// (Apache-2.0, Copyright (c) 2025-present Mohamed Boudra). The runner's group
// guard or Windows job owns agy and the commands it starts.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { localProgramCommand } from "../../platform/local-program-command.js";
import { stopLocalCommands } from "../../platform/local-program-owner.js";
import { commitEnvironment } from "../git.js";
import { LocalFailure, saveLocalSession } from "../launch.js";
import type { LocalRun } from "../runner.js";
import { AgyFailure, agyError, diagnostic } from "./errors.js";
import { boundedText } from "./native.js";
import { agyFull, agyPermissions } from "./permissions.js";
import { agyProfile } from "./profile.js";
import { AgyClient } from "./protocol.js";
import { openSession } from "./session.js";
import { runTurns, type AgyTurn } from "./turn.js";

async function stop(child: ChildProcessWithoutNullStreams, client?: AgyClient) {
  stopLocalCommands();
  client?.close();
  const running = () => child.pid && child.exitCode === null && child.signalCode === null;
  if (running()) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await Promise.race([exited, delay(400, undefined, { ref: false })]);
    if (running()) {
      child.kill("SIGKILL");
      await exited;
    }
  }
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
}

export async function runAntigravity(input: LocalRun) {
  const { launch, sessionDirectory, cwd, signal } = input;
  let profile: Awaited<ReturnType<typeof agyProfile>> | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let client: AgyClient | undefined;
  let turn: AgyTurn | undefined;
  try {
    profile = await agyProfile(input.env, {
      directory: sessionDirectory,
      inherit: launch.inheritUserConfig,
      full: agyFull(input),
      tools: input.tools
    });
    const permissions = await agyPermissions(input, profile);
    if (!launch.inheritUserConfig)
      Object.assign(profile.env, await commitEnvironment(cwd, profile.home, profile.env, "Antigravity"));
    const command = localProgramCommand(input.executablePath, profile.args, profile.env);
    signal.throwIfAborted();
    child = spawn(command.file, command.args, {
      cwd,
      env: profile.env,
      windowsHide: true,
      windowsVerbatimArguments: command.batch,
      stdio: ["pipe", "pipe", "pipe"]
    });
    client = new AgyClient(child, signal, launch.model, (chunk) => turn?.stderr(chunk));
    const { version, sessionId, brief } = await openSession(client, input, profile.full);
    await saveLocalSession(sessionDirectory, {
      program: "antigravity",
      model: launch.model,
      sessionId,
      version
    });
    return await runTurns(input, client, profile, sessionId, brief, permissions, (active) => {
      turn = active;
    });
  } catch (error) {
    let failure = agyError(error, launch.model);
    // agy can redirect a disk-full abort exclusively into its own log.
    // Never print this tail or use it as evidence of a quota rejection.
    if (profile && client?.status === 2 && failure instanceof AgyFailure && failure.kind === "exit") {
      const text = await boundedText(profile.home, ["agy.log"], 256 * 1024);
      const before = text.split("\nSIGABRT: abort")[0].slice(-8192);
      if (/^[EW]\d{4} .*\.go:\d+\] .*: (?:no space left on device|database or disk is full)$/mu.test(before))
        failure = new AgyFailure("storage");
    }
    if (signal.aborted)
      failure = new AgyFailure(signal.reason instanceof LocalFailure ? "timeout" : "cancelled");
    diagnostic(client?.operation ?? "start", failure, client?.status ?? child?.signalCode);
    throw failure;
  } finally {
    try {
      if (child) await stop(child, client);
    } finally {
      await profile?.close();
    }
  }
}
