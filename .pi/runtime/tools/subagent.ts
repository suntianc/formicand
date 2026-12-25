import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defineSubagentTools, type SubagentToolContext } from "../../../dist/src/runtime/subagent-tools.js";
import { runtimeSettingsEnv } from "../../../dist/src/runtime/runtime-settings.js";
import { loadConfig } from "../helpers.ts";

export function registerSubagentTools(pi: ExtensionAPI, context: SubagentToolContext): void {
  defineSubagentTools(context, runtimeSettingsEnv(loadConfig()), ({ execute, ...tool }) => {
    pi.registerTool({
      ...tool,
      execute(_id, params, signal, _update, ctx) {
        return execute(params, signal, () => ctx.abort());
      }
    });
  });
}
