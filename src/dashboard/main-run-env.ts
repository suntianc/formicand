import { formicandDataPaths } from "../../scripts/data-home.cjs";
import type { PiThinkingLevel } from "../kit/model/model-settings.js";
import { roleConnectionEnv, type ResolvedModelRole } from "../runtime/role-models.js";
import { MAIN_MODEL_FROM_CONFIG, MAIN_TURN_MODEL, MAIN_TURN_PROFILE } from "../runtime/main-turn-model.js";

/**
 * The environment a Main run is spawned with.
 *
 * Its own module, and a pure function, so it can be asserted without starting
 * a Dashboard: importing `dashboard.ts` binds a port, which is why every other
 * test of that file spawns it as a process instead.
 *
 * Two of these values are locations the Agent process cannot derive on its
 * own, and both were learned the hard way — see the comments below.
 */
export interface MainRunEnvInput {
  baseUrl: string;
  apiKey: string;
  model: string;
  taskWorkspace: string;
  projectDirectory?: string;
  taskId: string;
  runId: string;
  /** Where this Dashboard answers, for the host-dependent Agent tools. */
  dashboardUrl: string;
  piAgentDir?: string;
  projectRoot?: string;
  /**
   * The connection and model this Run was admitted with. A connection chosen
   * from the local registry pins its whole profile, so a role-selected
   * connection never inherits the active one's protocol, reasoning level or
   * output limits. Environment-managed and legacy single connections keep
   * their existing path: the child reads the same configuration file.
   */
  selection?: ResolvedModelRole;
  /** Per-request override; omitted so the child inherits the connection default. */
  thinkingLevel?: PiThinkingLevel;
  /** The model the message asked for, which later turns keep on this connection. */
  chosenModel?: string;
}

export function mainRunEnv(input: MainRunEnvInput): Record<string, string> {
  const choice = input.selection?.source === "explicit" ? input.model : input.chosenModel;
  const profileId = choice && input.selection?.source !== "retry" ? input.selection?.profileId : undefined;
  return {
    FORMICAND_API_BASE: input.baseUrl,
    FORMICAND_API_KEY: input.apiKey,
    FORMICAND_MODEL: input.model,
    ...(input.selection?.connectionId
      ? roleConnectionEnv(input.selection)
      : input.thinkingLevel
        ? { FORMICAND_REASONING_EFFORT: input.thinkingLevel }
        : {}),
    // A named profile refreshes only itself. An unbound launch follows the
    // host settings. Environment and replay launches keep their original values.
    ...(profileId || (input.selection && ["active", "host", "project"].includes(input.selection.source))
      ? {
          [MAIN_MODEL_FROM_CONFIG]: "1",
          ...(profileId ? { [MAIN_TURN_PROFILE]: profileId } : {}),
          ...(choice ? { [MAIN_TURN_MODEL]: choice } : {})
        }
      : {}),
    FORMICAND_WORKSPACE: input.taskWorkspace,
    FORMICAND_PROJECT_DIR: input.projectDirectory ?? input.taskWorkspace,
    FORMICAND_TASK_ID: input.taskId,
    FORMICAND_RUN_ID: input.runId,
    // Where the host-dependent tools reach this Dashboard and its credentials.
    FORMICAND_DASHBOARD_URL: input.dashboardUrl,
    FORMICAND_INITIAL_PROMPT: "1",
    PI_CODING_AGENT_DIR: input.piAgentDir ?? formicandDataPaths().piAgentDir
  };
}
