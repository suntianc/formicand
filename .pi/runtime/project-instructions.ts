import { getAgentDir, loadProjectContextFiles } from "@earendil-works/pi-coding-agent";

type ContextFile = { path: string; content: string };

/**
 * The section as Pi writes it: `renderProjectContext` in Pi's system-prompt.js
 * (not exported), inside the tag Pi gives every section but the preamble.
 */
function render(files: readonly ContextFile[]): string {
  if (!files.length) return "";
  const body = [
    "Project-specific instructions and guidelines:",
    ...files.map(
      ({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`
    )
  ].join("\n\n");
  return `<project_context>\n${body}\n</project_context>`;
}

const fingerprint = (files: readonly ContextFile[]) =>
  JSON.stringify(files.map(({ path, content }) => [path, content]));

/**
 * The project's instructions files (AGENTS.md or CLAUDE.md in the working
 * directory and above it, and the one in Pi's own directory).
 *
 * Pi reads them once, when the process starts. `/reload` reads them again:
 * when they changed since the start, the section in Main's system prompt is
 * written from the new text, which costs one request without the cached
 * prefix; unchanged files leave Pi's section, and the cache, as they were.
 */
export function createProjectInstructions(cwd: string, agentDir: string = getAgentDir()) {
  const read = () => loadProjectContextFiles({ cwd, agentDir });
  const started = fingerprint(read());
  let replaced: string | undefined;
  return {
    /** Read the files again; the next request carries them when they changed. */
    reload() {
      const files = read();
      replaced = fingerprint(files) === started ? undefined : render(files);
    },
    /** The section to send, given the one Pi wrote at the start; empty when no file is left. */
    section(current: string | undefined): string | undefined {
      return replaced ?? current;
    }
  };
}
