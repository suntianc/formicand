import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runDiskSearch } from "../../src/kit/search/file-search.mjs";

// Keep the Pi names and parameters so calls still pass through the brain's
// normal path guard. The shared disk search can work without fd or ripgrep.
export function registerFileSearch(pi: ExtensionAPI, cwd: string) {
  const common = {
    pattern: Type.String({ maxLength: 4096 }),
    path: Type.Optional(Type.String({ description: "Search from this path instead of the working folder." })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000 }))
  };
  pi.registerTool({
    name: "find",
    label: "Find",
    description:
      "Find files by glob relative to the search folder, e.g. **/*.md. Returns up to 1000 paths by default.",
    parameters: Type.Object(common),
    async execute(_id, params, signal) {
      const { paths, limitReached } = await runDiskSearch("find", params, { cwd, signal });
      const lines: string[] = [];
      let bytes = 0;
      for (const path of paths) {
        bytes += Buffer.byteLength(path) + 1;
        if (bytes > 65536) break;
        lines.push(path);
      }
      const truncated = limitReached || lines.length < paths.length;
      if (truncated) lines.push("[Results truncated. Narrow the pattern or path.]");
      return {
        content: [{ type: "text", text: lines.join("\n") || "No files found matching pattern" }],
        details: { truncated }
      };
    }
  });
  pi.registerTool({
    name: "grep",
    label: "Grep",
    description:
      "Search files for a regular expression or literal text. Returns matching paths and lines, up to 100 matches by default.",
    parameters: Type.Object({
      ...common,
      glob: Type.Optional(Type.String()),
      ignoreCase: Type.Optional(Type.Boolean()),
      literal: Type.Optional(Type.Boolean()),
      context: Type.Optional(Type.Integer({ minimum: 0 }))
    }),
    async execute(_id, params, signal) {
      const { text, limitReached, linesTruncated, outputLimitReached, skippedFiles } = await runDiskSearch(
        "grep",
        params,
        { cwd, signal }
      );
      const truncated = limitReached || linesTruncated || outputLimitReached;
      const parts = [text || "No matches found"];
      if (truncated) parts.push("[Results truncated. Narrow the pattern or path.]");
      if (skippedFiles.length) parts.push("[" + String(skippedFiles.length) + " oversized files skipped]");
      return {
        content: [{ type: "text", text: parts.join("\n") }],
        details: { truncated, skipped: skippedFiles.length }
      };
    }
  });
}
