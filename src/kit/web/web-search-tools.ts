import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createWebTools,
  WEB_TOOL_DESCRIPTIONS,
  type WebToolOptions,
  type WebToolResult
} from "./web-tools.js";

/**
 * Register `search` and `visit`.
 *
 * A delegated session passes the services it starts with, and gets no tools when
 * search is off. Main passes a function read at every call: its tools stay
 * declared whatever the setting, so switching search on or off never changes the
 * tool list a provider caches the conversation's prefix under; while it is off
 * the tools fail with `offMessage`, and the settings update tells the model so.
 */
export function registerWebSearchTools(
  pi: ExtensionAPI,
  options: WebToolOptions | undefined | (() => WebToolOptions | undefined),
  offMessage = "Web search is off."
) {
  const current = typeof options === "function" ? options : () => options;
  if (typeof options !== "function" && !current()) return;
  let built: { options: WebToolOptions; tools: ReturnType<typeof createWebTools> } | undefined;
  const toolsNow = () => {
    const latest = current();
    if (!latest) throw new Error(offMessage);
    if (built?.options !== latest) built = { options: latest, tools: createWebTools(latest) };
    return built.tools;
  };
  for (const name of ["search", "visit"] as const) {
    pi.registerTool({
      name,
      label: name === "search" ? "Web Search" : "Read Web Source",
      description: WEB_TOOL_DESCRIPTIONS[name],
      parameters:
        name === "search"
          ? Type.Object({
              query: Type.String(),
              numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }))
            })
          : Type.Object({
              url: Type.String(),
              start: Type.Optional(
                Type.Integer({
                  minimum: 0,
                  description: "Where to read on in a long page, as the previous part gave it."
                })
              )
            }),
      async execute(_id, params, signal) {
        const result = (await toolsNow().get(name)!.execute(params, signal)) as WebToolResult;
        return { content: [{ type: "text" as const, text: result.text }], details: result.details };
      }
    });
  }
}
