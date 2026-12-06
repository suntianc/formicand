import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The personal Agent keeps its own data home and never reads or writes Formicand's. */
export function agentHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return resolve(env.FORMICAND_AGENT_HOME || join(home, ".formicand-agent"));
}
