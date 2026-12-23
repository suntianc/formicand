import { join } from "node:path";

// Optional host tools can be shared. Model, session and data settings stay private.
const sharedTools = new Set(["FORMICAND_BROWSER_EXECUTABLE", "FORMICAND_PYTHON", "FORMICAND_WHISPER_MODEL"]);

/**
 * A personal Agent started from inside Formicand, say by a command Formicand's
 * Agent runs, inherits the settings Formicand hands its own processes: its
 * model connection, data home and Pi directory. They belong to the other
 * application, so the personal Agent drops them and sets its own.
 */
export function dropInheritedSettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env))
    if (
      (name.startsWith("FORMICAND_") && !name.startsWith("FORMICAND_AGENT_") && !sharedTools.has(name)) ||
      name.startsWith("PI_")
    )
      delete env[name];
}

/** Set for the brain's process, and so for everything its tools run. */
export const BRAIN_MARK = "FORMICAND_AGENT_BRAIN";

/**
 * The `queen` command is the owner's: it changes the settings, pairs devices
 * and stops the service. The brain's tools run as the same user, so it tells
 * them apart by the environment they inherit.
 */
export function startedByBrain(env: NodeJS.ProcessEnv): boolean {
  return env[BRAIN_MARK] === "1";
}

/** The model catalog's daily copy, which lives in this application's own data home. */
export const catalogCopy = (home: string) => join(home, "models-dev.json");
