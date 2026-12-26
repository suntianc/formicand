import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { localProgramCommand } from "../platform/local-program-command.js";
import { setTimeout as delay } from "node:timers/promises";
import { signalProcessGroup, usesProcessGroups } from "../platform/process-group.js";
import { stopWindowsJobTree } from "../platform/windows-job-tree.js";
import { isLocalModelId, localProfileId, type LocalProgram } from "./selection.js";
import type { LocalEffort } from "./settings.js";

export interface ProgramModel {
  id: string;
  profileId: string;
  name?: string;
  levels: LocalEffort[];
  defaultEffort?: LocalEffort;
}

export interface UsageWindow {
  id: string;
  group?: string;
  name?: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
}

export interface ProbeResult {
  loggedIn?: boolean;
  plan?: string;
  models: ProgramModel[];
  limits?: UsageWindow[];
}

export interface ProbeContext {
  executablePath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal: AbortSignal;
}

export class ProbeFailure extends Error {
  constructor(readonly reason: "error" | "outdated" | "not_logged_in" = "error") {
    super(reason);
  }
}

export function isLoginError(error: unknown) {
  return (
    (error instanceof ProbeFailure && error.reason === "not_logged_in") ||
    (typeof error === "object" && error !== null && "code" in error && error.code === -32000) ||
    (error instanceof Error &&
      /auth(?:entication)? required|not (?:logged|signed) in|please (?:log|sign) in|unauthenticated|run .* login/i.test(
        error.message
      ))
  );
}

export function displayText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 160 || /[\x00-\x1f\x7f\ufffd]/.test(value))
    return undefined;
  return value.trim();
}

export function resetTime(value: unknown): string | undefined {
  const ms = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return ms > 0 && ms <= 8640000000000000 ? new Date(ms).toISOString() : undefined;
}

function effort(value: unknown): LocalEffort | undefined {
  if (value === "none") return "off";
  switch (value) {
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return value;
    default:
      return undefined;
  }
}

export function programModel(
  program: LocalProgram,
  id: unknown,
  label: unknown,
  options: unknown,
  current?: unknown
): ProgramModel[] {
  if (!isLocalModelId(id)) return [];
  const name = displayText(label);
  const levels = Array.isArray(options)
    ? [...new Set(options.map(effort).filter((level) => level !== undefined))]
    : [];
  const defaultEffort = effort(current);
  return [
    {
      id,
      profileId: localProfileId(program, id),
      ...(name ? { name } : {}),
      levels,
      ...(defaultEffort && levels.includes(defaultEffort) ? { defaultEffort } : {})
    }
  ];
}

/** Stop waiting for a protocol that never answers. The process owner closes its pipes in finally. */
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
  });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function optionalUsage<T>(
  read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  timeout = 3000
): Promise<T | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  try {
    // The reader owns cancellation. A separate usage process must also finish cleanup before returning.
    return await read(deadline);
  } catch (error) {
    // A missing/old usage command or a slow quota service must not discard a successful handshake.
    if (signal.aborted || isLoginError(error)) throw error;
    return undefined;
  }
}

/** A CLI that is updating its account may finish after its result is visible. */
export interface DeferredExit {
  shutdown: AbortSignal;
  defer(wait: Promise<void>): void;
}

type Launch = (file: string, args: string[], env?: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;

/** A probe owns just the process group it starts. Output and protocol errors never reach the HTTP response. */
export async function withProbeChild<T>(
  context: ProbeContext,
  work: (launch: Launch) => Promise<T>,
  exit?: DeferredExit & { graceMs: number; dispose(): void }
): Promise<T> {
  const failure = new AbortController();
  const signal = AbortSignal.any([context.signal, failure.signal]);
  let child: ChildProcessWithoutNullStreams | undefined;
  let onClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  let started = 0;
  let spawned = 0;
  let stderr = "";
  const launch: Launch = (file, args, env = context.env) => {
    signal.throwIfAborted();
    if (child) throw new ProbeFailure();
    const command = localProgramCommand(file, args, env);
    started = Date.now();
    const processHandle = spawn(command.file, command.args, {
      cwd: context.cwd,
      env,
      detached: usesProcessGroups,
      windowsHide: true,
      windowsVerbatimArguments: command.batch,
      stdio: ["pipe", "pipe", "pipe"]
    });
    spawned = Date.now();
    child = processHandle;
    processHandle.once("close", onClose);
    const fail = (error: Error) => failure.abort(error);
    processHandle.on("error", fail);
    processHandle.stdin.on("error", fail);
    processHandle.stdout.on("error", fail);
    processHandle.stderr.on("error", fail);
    let size = 0;
    processHandle.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        // A protocol reader may otherwise keep buffering an unterminated line during shutdown.
        processHandle.stdout.destroy();
        failure.abort(new ProbeFailure());
      }
    });
    processHandle.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8", 0, 4096);
    });
    return processHandle;
  };
  const finish = async (target: ChildProcessWithoutNullStreams, deadline: AbortSignal) => {
    target.stdin.end();
    if (!target.pid) return;
    try {
      await untilAborted(closed, deadline);
      return;
    } catch (error) {
      if (error !== deadline.reason) throw error;
    }
    const waitForClose = () => Promise.race([closed.then(() => true), delay(500, false, { ref: false })]);
    try {
      if (usesProcessGroups) signalProcessGroup(target, "SIGKILL");
      else if (target.exitCode === null) await stopWindowsJobTree(target.pid, started, spawned);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On macOS a group whose last child is exiting can return EPERM before Node reaps it.
      // A real permission failure must still be reported if the child does not close.
      if (usesProcessGroups && code === "EPERM" && (await waitForClose())) return;
      if (code !== "ESRCH") throw error;
    }
    target.stdout.destroy();
    target.stderr.destroy();
    await waitForClose();
  };
  let completed = false;
  try {
    signal.throwIfAborted();
    const result = await untilAborted(work(launch), signal);
    completed = true;
    return result;
  } catch (error) {
    if (isLoginError(error) || isLoginError(new Error(stderr))) throw new ProbeFailure("not_logged_in");
    if (/unknown (?:command|option|subcommand)|unrecognized subcommand|outdated|too old/i.test(stderr))
      throw new ProbeFailure("outdated");
    throw error;
  } finally {
    if (!child) exit?.dispose();
    else if (exit && completed && !signal.aborted && exit.graceMs > 0) {
      const deadline = AbortSignal.any([exit.shutdown, failure.signal, AbortSignal.timeout(exit.graceMs)]);
      exit.defer(finish(child, deadline).finally(exit.dispose));
    } else {
      // Reap a failed or cancelled probe before publishing its status or starting its replacement.
      await finish(child, AbortSignal.timeout(signal.aborted ? 50 : 400)).finally(exit?.dispose);
    }
  }
}

export function readCommand(context: ProbeContext, args: string[]): Promise<string> {
  return withProbeChild(context, async (launch) => {
    const child = launch(context.executablePath, args);
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    if (code !== 0) throw new ProbeFailure();
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output)).trim();
  });
}
