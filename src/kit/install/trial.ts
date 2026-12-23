import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

/**
 * A version an update put in place is on trial, with `previous` kept beside
 * `current`, until it has run for two minutes in one go. What starts the
 * service goes back from one that fails at once: five starts within two
 * minutes. One that runs for half a minute or more before each failure never
 * starts that often, so the service itself counts the runs that broke off, and
 * goes back at its fifth start too (abandonTrial in setup.ts).
 *
 * `trial-started` holds that count and when the run under way began. A run
 * that ends as asked takes its start back; one still there at the next start
 * broke off, unless the machine was restarted, asleep or off for a while in
 * between.
 */
const TRIAL = "trial-started";
/** The starts run.sh and the Windows keeper count, while `previous` is kept. */
const STARTS = "starts";

/** How long a new version runs in one go before the way back is dropped. */
export const CONFIRM_MS = 2 * 60_000;
/** On top of that, what a start and the system's pause before it may take. */
const RESTART_MS = 60_000;

interface Trial {
  /** Runs that broke off. */
  failures: number;
  /** When the run under way began. */
  startedAt?: number;
}

function readTrial(root: string): Trial | undefined {
  let text: string;
  try {
    text = readFileSync(join(root, TRIAL), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { failures, startedAt } = JSON.parse(text) as Partial<Record<keyof Trial, unknown>>;
    if (typeof failures === "number")
      return { failures, ...(typeof startedAt === "number" ? { startedAt } : {}) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  // Up to 0.2.0 the file held only the time of the first start; one cut short by a power cut holds nothing.
  return { failures: 0 };
}

const writeTrial = (root: string, trial: Trial) => {
  writeFileSync(join(root, TRIAL), `${JSON.stringify(trial)}\n`);
};

/** Notes that a run on trial begins. Returns how many before it broke off. */
export function beginTrialRun(root: string): number {
  const { failures, startedAt } = readTrial(root) ?? { failures: 0 };
  const now = Date.now();
  const brokeOff =
    startedAt !== undefined &&
    startedAt > now - uptime() * 1000 &&
    startedAt <= now &&
    now - startedAt < CONFIRM_MS + RESTART_MS;
  const trial = { failures: failures + (brokeOff ? 1 : 0), startedAt: now };
  writeTrial(root, trial);
  return trial.failures;
}

/** Notes that the run under way ends because it was asked to, which says nothing against its version. */
export function endTrialRun(root: string): void {
  rmSync(join(root, STARTS), { force: true });
  const trial = readTrial(root);
  if (trial) writeTrial(root, { failures: trial.failures });
}

/** The trial is over, or begins anew. */
export function clearTrial(root: string): void {
  rmSync(join(root, TRIAL), { force: true });
}
