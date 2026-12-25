import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Paths a tool call names inside one directory.
 *
 * A guard reads every string in a call's input (a file tool's path, a shell
 * command) and finds the places that spell the directory: absolute, and through
 * `~` or `$HOME` when it sits in the home folder. This is NOT a sandbox: a
 * command that builds the path at run time is not seen.
 */

const PATH_TAIL = String.raw`[^\s'"\`;|&<>()]*`;
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every string inside a tool call's input. */
export function callStrings(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) callStrings(item, found);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) callStrings(item, found);
  return found;
}

/** The ways a call can spell a directory: absolute, and through `~` or `$HOME` when it sits in the home folder. */
function spellings(
  root: string,
  userHome: string
): Array<{ prefix: string; expand: (rest: string) => string }> {
  const forms = [{ prefix: root, expand: (rest: string) => root + rest }];
  // On the current drive Windows also accepts a rooted path without its drive letter.
  if (sep === "\\" && /^[A-Z]:/i.test(root) && resolve(root.slice(2)) === root)
    forms.push({ prefix: root.slice(2), expand: (rest: string) => root + rest });
  const inside = relative(userHome, root);
  if (inside && !inside.startsWith("..") && !isAbsolute(inside)) {
    const tail = inside.split(sep).join("/");
    for (const lead of ["~/", "$HOME/", "${HOME}/"])
      forms.push({ prefix: lead + tail, expand: (rest: string) => join(userHome, inside) + rest });
  }
  return forms;
}

/** Every path inside `root` a tool call names, as written and resolved. */
export function* namedPaths(
  input: unknown,
  root: string,
  userHome: string
): Generator<{ spelled: string; target: string }> {
  const forms = spellings(root, userHome);
  for (const text of callStrings(input))
    for (const { prefix, expand } of forms) {
      const windows = sep === "\\";
      // A shell command can write a space as `\ `.
      const base = windows
        ? prefix.split(/[\\/]/).map(escape).join("[\\\\/]")
        : escape(prefix).replaceAll(" ", "\\\\? ");
      const boundary = windows ? String.raw`[\\/\s'"\`;|&<>()]` : String.raw`[/\s'"\`;|&<>()]`;
      const start = windows && /^[\\/]/.test(prefix) ? "(?<![\\w:/\\\\.-])" : "";
      const pattern = new RegExp(`${start}${base}(?=$|${boundary})(${PATH_TAIL})`, windows ? "gi" : "g");
      for (const match of text.matchAll(pattern))
        yield { spelled: match[0], target: resolve(expand(match[1])) };
    }
}
