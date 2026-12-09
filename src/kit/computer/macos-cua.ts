import { StdioToolClient } from "./stdio-tool-client.js";

/** Errors Cua Driver reports before it delivers any input. */
const REFUSALS: Record<string, string> = {
  background_unavailable: "background_unavailable",
  target_focus_unconfirmed: "background_unavailable",
  target_occluded: "background_unavailable",
  window_minimized: "target_changed",
  window_id_not_found: "target_changed",
  window_target_not_found: "target_changed",
  window_owner_pid_mismatch: "target_changed",
  point_outside_window: "invalid_argument",
  invalid_arguments: "invalid_argument",
  permission_denied: "permission_denied"
};

/**
 * One resident `cua-driver mcp --direct --embedded` process. Embedded mode
 * leaves macOS privacy grants with the app that started this backend, so the
 * driver needs no permission of its own.
 */
export class MacCuaClient extends StdioToolClient {
  constructor(executable: string, home?: string) {
    super({
      name: "Cua Driver",
      command: executable,
      args: ["mcp", "--direct", "--embedded", "--no-overlay"],
      env: {
        DO_NOT_TRACK: "1",
        CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
        CUA_DRIVER_RS_UPDATE_CHECK: "0",
        ...(home && { CUA_DRIVER_RS_HOME: home })
      },
      refusals: REFUSALS
    });
  }
}
