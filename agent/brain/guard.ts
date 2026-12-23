import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { containsFilePath } from "../../src/kit/file-path.js";
import { callStrings, namedPaths } from "../../src/kit/path-mentions.js";
import { processKillRefusal } from "../../src/kit/process-kill.js";
import { skillsDirectory } from "./installed.js";

/**
 * Keeps the brain's tools out of the personal Agent's own data.
 *
 * The data home holds the model key (in `secrets/` or the system keychain under
 * this name), the pairing identity, the settings and the brain's sessions;
 * nothing the owner asks for needs them, and a model that reads its own key
 * can hand it to anyone who messages it. Only the brain's working folder
 * inside the home stays reachable, and the installed skills, which tools may
 * read and run. The file tools may not change a skill; a command is not
 * stopped from it (a skill's scripts must run, and a command that writes
 * through the same path cannot be told apart), so a skill the owner approved
 * stays as approved only as far as this guard reaches.
 *
 * Like Formicand's guard this is NOT a sandbox: commands run as the owner, and
 * one that builds a path at run time (`cd ..` then a relative name, variables,
 * interpreters) is not seen. It refuses calls that name the data:
 *
 * - the home spelled absolute or through `~` and `$HOME`;
 * - a `..` path that climbs from the working folder into the home;
 * - this application's name, which is the default home's folder name, the
 *   keychain service and the old name of the command that changes its settings;
 * - a shell line that runs that command, `queen`. The word alone is the
 *   owner's to use, in a file name or a search.
 */
const OWN_NAME = "formicand-agent";
const OWN_COMMAND =
  /(?:^|[;&|(`\n]|\$\()\s*(?:\w+=\S*\s+)*(?:(?:sudo|exec|nohup|command|env)\s+(?:-\S+\s+)*)?(?:\S*[\\/])?(queen)(?:\.cmd)?(?=\s|$)/;

const RELATIVE_CLIMB = /(?:^|[\s'"`=:;|&<>()])(\.\.(?:[\\/][^\s'"`;|&<>()]*)?)/g;

export function ownDataReason(path: string, work: string): string {
  return (
    `${path} is the personal Agent's own data (its model key, pairing, settings and sessions); tools may not read, list, change or run it. ` +
    `Nothing the owner asks for needs it. Work in ${work} or in the owner's own folders. ` +
    "Installed skills may be read and run; they change only through install_skill and remove_skill."
  );
}

/** Pi's tools that change files; installed skills are closed to them. */
const FILE_WRITERS = new Set(["edit", "write"]);

/** The reason to refuse one brain tool call, or undefined when it may run. */
export function brainToolRefusal(
  toolName: string,
  input: unknown,
  home: string,
  work: string,
  userHome: string = homedir()
): string | undefined {
  const root = resolve(home);
  const skills = FILE_WRITERS.has(toolName) ? undefined : skillsDirectory(root);
  const allowed = (target: string) =>
    !containsFilePath(root, target) ||
    containsFilePath(work, target) ||
    (skills !== undefined && containsFilePath(skills, target));
  for (const text of callStrings(input)) {
    // A path into the working folder may spell the home; the rest of the text is checked without it.
    let rest = text;
    for (const { spelled, target } of namedPaths(text, root, userHome)) {
      if (!allowed(target)) return ownDataReason(spelled, work);
      rest = rest.replace(spelled, " ");
    }
    for (const match of rest.matchAll(RELATIVE_CLIMB))
      if (!allowed(resolve(work, match[1]))) return ownDataReason(match[1], work);
    if ((sep === "\\" ? rest.toLowerCase() : rest).includes(OWN_NAME)) return ownDataReason(OWN_NAME, work);
  }
  const command =
    toolName === "bash" || toolName === "powershell" ? (input as { command?: unknown }).command : undefined;
  if (typeof command === "string" && OWN_COMMAND.test(command)) return ownDataReason("queen", work);
  return processKillRefusal(toolName, input)?.reason;
}
