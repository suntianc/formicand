import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createWebTools, type WebToolOptions } from "../../../dist/src/tools/web-tools.js";

/**
 * Register `search` and `visit`.
 *
 * A delegated session passes the provider it starts with, and gets no tools when
 * search is off. Main passes a function read at every call: its tools stay
 * declared whatever the setting, so switching search on or off never changes the
 * tool list a provider caches the conversation's prefix under; while it is off
 * the tools fail, and the settings update tells the model so.
 */
export function registerWebSearchTools(
  pi: ExtensionAPI,
  options: WebToolOptions | undefined | (() => WebToolOptions | undefined)
) {
  const current = typeof options === "function" ? options : () => options;
  const initial = current();
  if (typeof options !== "function" && !initial) return;
  // The definitions are the same for every provider; tools are built again only for new options.
  const definitions = createWebTools(initial ?? { provider: "exa" });
  let built: { options: WebToolOptions; tools: ReturnType<typeof createWebTools> } | undefined = initial
    ? { options: initial, tools: definitions }
    : undefined;
  const toolsNow = () => {
    const latest = current();
    if (!latest)
      throw new Error("Web search is off in Formicand's settings. The user can switch it on there.");
    if (built?.options !== latest) built = { options: latest, tools: createWebTools(latest) };
    return built.tools;
  };
  for (const name of ["search", "visit"] as const) {
    pi.registerTool({
      name,
      label: name === "search" ? "Web Search" : "Read Web Source",
      description: definitions.get(name)!.description!,
      parameters:
        name === "search"
          ? Type.Object({
              query: Type.String(),
              numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }))
            })
          : Type.Object({ url: Type.String(), goal: Type.Optional(Type.String()) }),
      async execute(_id, params, signal) {
        const result = await toolsNow().get(name)!.execute(params, signal);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      }
    });
  }
}
