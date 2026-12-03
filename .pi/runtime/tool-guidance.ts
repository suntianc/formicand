import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Register tools with their guidance in their own descriptions.
 *
 * Main and Subagents start Pi with Formicand's system prompt, so Pi renders no
 * tool list and no rules section: a tool's one-line snippet would reach
 * nothing, and its guidelines belong with the tool. They are appended to the
 * description, which the model reads exactly while the tool is loaded, so the
 * system prompt does not change when a tool group is enabled.
 */
export function withToolGuidance(pi: ExtensionAPI): ExtensionAPI {
  const registerTool: ExtensionAPI["registerTool"] = (tool) => {
    const { promptSnippet: _snippet, promptGuidelines, ...rest } = tool;
    pi.registerTool(
      promptGuidelines?.length
        ? {
            ...rest,
            description: `${tool.description}\n\n${promptGuidelines.map((rule) => `- ${rule}`).join("\n")}`
          }
        : rest
    );
  };
  return new Proxy(pi, {
    get(target, key) {
      if (key === "registerTool") return registerTool;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}
