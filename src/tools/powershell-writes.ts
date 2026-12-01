import { dirname, isAbsolute, join } from "node:path";

/**
 * Write targets named by one PowerShell command, for the protected-path guard.
 *
 * Mirrors the bash reading in protected-call: cmdlets and their aliases that
 * create, change, move or delete files, redirections, `[IO.File]` writes, and
 * the location changes that decide where a relative target lands. A command
 * that builds a path at run time is not seen; like the bash guard this is a
 * tool-call boundary, not a sandbox.
 */

export interface PowerShellWrite {
  path: string;
  directory?: string;
  unresolved?: boolean;
}

export interface PowerShellBase {
  directory?: string;
  unresolved: boolean;
}

/** Reads a POSIX shell command nested in PowerShell (`bash -c`, `git`). */
export type PosixWrites = (command: string, base: PowerShellBase) => PowerShellWrite[];

type Token = { kind: "word" | "op"; value: string };

const BREAKS = new Set(["|", ";", "&&", "||", "\n", "(", ")", "{", "}"]);

/** Parameters that never take a value; every other named parameter takes the next word. */
const SWITCHES = new Set([
  "force",
  "recurse",
  "append",
  "noclobber",
  "passthru",
  "nonewline",
  "whatif",
  "confirm",
  "verbose",
  "debug",
  "container",
  "asbytestream",
  "raw",
  "usebasicparsing",
  "update"
]);
const PATH_PARAMETERS = new Set(["path", "literalpath", "lp", "pspath", "filepath", "outfile"]);
const DESTINATION_PARAMETERS = new Set(["destination", "destinationpath"]);

/** Every path argument is written. */
const WRITERS = new Set([
  "set-content",
  "sc",
  "add-content",
  "ac",
  "clear-content",
  "clc",
  "out-file",
  "new-item",
  "ni",
  "mkdir",
  "md",
  "remove-item",
  "rm",
  "del",
  "erase",
  "rd",
  "rmdir",
  "ri",
  "set-item",
  "si",
  "clear-item",
  "cli",
  "export-csv",
  "epcsv",
  "export-clixml",
  "tee-object",
  "tee",
  "rename-item",
  "ren",
  "rni",
  "move-item",
  "mv",
  "move",
  "mi"
]);
/** Only the destination is written. */
const COPIERS = new Set(["copy-item", "cp", "copy", "cpi", "expand-archive", "compress-archive"]);
/** Only `-OutFile` is written. */
const DOWNLOADERS = new Set(["invoke-webrequest", "iwr", "curl", "wget", "invoke-restmethod", "irm"]);
const LOCATION = new Set(["set-location", "cd", "sl", "chdir", "push-location", "pushd"]);
const POP_LOCATION = new Set(["pop-location", "popd"]);

const DOTNET_WRITE =
  /\[(?:System\.)?IO\.(?:File|Directory)\]::(?:WriteAll\w*|AppendAll\w*|Create\w*|Delete|Move|Copy|Replace|Open\w*|SetAttributes)\s*\(\s*(?:'([^']*)'|"([^"]*)")(?:\s*,\s*(?:'([^']*)'|"([^"]*)"))?/gi;

export function powershellWrites(
  command: string,
  posix: PosixWrites,
  initial: PowerShellBase = { unresolved: false }
): PowerShellWrite[] {
  const writes: PowerShellWrite[] = [];
  // .NET resolves a relative path from the process directory, not the PowerShell location.
  for (const match of command.matchAll(DOTNET_WRITE)) {
    // Unmatched alternatives are undefined at run time although typed as strings.
    for (const value of match.slice(1)) {
      const target = value ? writeOf(value, initial) : undefined;
      if (target) writes.push(target);
    }
  }
  const state: PowerShellBase & { stack: PowerShellBase[] } = { ...initial, stack: [] };
  let words: string[] = [];
  const flush = () => {
    const segment = words;
    words = [];
    if (segment.length) writes.push(...segmentWrites(segment, state, posix));
  };
  const tokens = tokenize(command);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind === "word") {
      words.push(token.value);
      continue;
    }
    if (BREAKS.has(token.value)) {
      flush();
      continue;
    }
    // A redirection: the next word is the file it writes.
    const next = tokens.at(index + 1);
    if (next?.kind === "word") {
      const target = writeOf(next.value, state);
      if (target) writes.push(target);
      index += 1;
    }
  }
  flush();
  return writes;
}

function segmentWrites(
  segment: string[],
  state: PowerShellBase & { stack: PowerShellBase[] },
  posix: PosixWrites
): PowerShellWrite[] {
  const words = segment[0] === "&" || segment[0] === "." ? segment.slice(1) : segment;
  const name =
    (words[0] ?? "")
      .split(/[\\/]/)
      .at(-1)
      ?.toLowerCase()
      .replace(/\.exe$/, "") ?? "";
  const rest = words.slice(1);
  if (name === "git" || name === "bash" || name === "sh") return posix(words.map(quote).join(" "), state);
  if (name === "powershell" || name === "pwsh") {
    const flag = rest.findIndex((word) => /^-(?:c|command)$/i.test(word));
    return flag >= 0 && rest[flag + 1] ? powershellWrites(rest.slice(flag + 1).join(" "), posix, state) : [];
  }
  const { positional, named } = parameters(rest);
  if (POP_LOCATION.has(name)) {
    const previous = state.stack.pop();
    state.directory = previous?.directory;
    state.unresolved = previous ? previous.unresolved : true;
    return [];
  }
  if (LOCATION.has(name)) {
    if (name === "push-location" || name === "pushd")
      state.stack.push({ directory: state.directory, unresolved: state.unresolved });
    const value = named.get("path") ?? named.get("literalpath") ?? positional[0];
    const next = changeTo(state, value);
    state.directory = next.directory;
    state.unresolved = next.unresolved;
    return [];
  }
  const paths = [...pathValues(named), ...positional];
  let targets: string[] = [];
  if (WRITERS.has(name)) {
    targets = [...paths, ...destinations(named)];
    if (name === "new-item" || name === "ni") {
      const child = named.get("name");
      if (child !== undefined) targets = paths.length ? paths.map((path) => join(path, child)) : [child];
    }
    if (["rename-item", "ren", "rni"].includes(name)) {
      const source = pathValues(named)[0] ?? positional[0];
      const renamed = named.get("newname") ?? positional[1];
      targets = [source, renamed && source ? join(dirname(source), renamed) : undefined].filter(
        (value): value is string => value !== undefined
      );
    }
  } else if (COPIERS.has(name)) {
    const destination = destinations(named);
    targets = destination.length ? destination : positional.slice(1, 2);
  } else if (DOWNLOADERS.has(name)) {
    const outFile = named.get("outfile");
    targets = outFile === undefined ? [] : [outFile];
  }
  return targets.map((path) => writeOf(path, state)).filter((value) => value !== undefined);
}

const NAMED = [
  "path",
  "literalpath",
  "destination",
  "destinationpath",
  "filepath",
  "outfile",
  "newname",
  "name",
  ...SWITCHES
];

/** PowerShell accepts any unambiguous prefix (`mkdir -p dir`); path parameters win a tie, failing closed. */
function parameterName(key: string): string {
  return NAMED.find((name) => name === key) ?? NAMED.find((name) => name.startsWith(key)) ?? key;
}

function pathValues(named: Map<string, string>): string[] {
  return [...named].filter(([key]) => PATH_PARAMETERS.has(key)).map(([, value]) => value);
}

function destinations(named: Map<string, string>): string[] {
  return [...named].filter(([key]) => DESTINATION_PARAMETERS.has(key)).map(([, value]) => value);
}

/** Positional arguments and named parameter values; a comma list counts as several values. */
function parameters(words: string[]): { positional: string[]; named: Map<string, string> } {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!/^-[A-Za-z][\w-]*(?::|$)/.test(word)) {
      positional.push(...word.split(",").filter(Boolean));
      continue;
    }
    const colon = word.indexOf(":");
    const key = parameterName((colon < 0 ? word.slice(1) : word.slice(1, colon)).toLowerCase());
    if (colon >= 0) named.set(key, word.slice(colon + 1));
    else if (!SWITCHES.has(key) && index + 1 < words.length) {
      // Several values of one parameter (`-Path a,b`) keep the first; each is checked below too.
      const values = words[index + 1].split(",").filter(Boolean);
      named.set(key, values[0] ?? "");
      positional.push(
        ...(PATH_PARAMETERS.has(key) || DESTINATION_PARAMETERS.has(key) ? values.slice(1) : [])
      );
      index += 1;
    }
  }
  return { positional, named };
}

function changeTo(state: PowerShellBase, value: string | undefined): PowerShellBase {
  if (value === undefined || unknown(value)) return { directory: state.directory, unresolved: true };
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return { directory: value, unresolved: false };
  if (state.unresolved) return { directory: state.directory, unresolved: true };
  return { directory: join(state.directory ?? ".", value), unresolved: false };
}

function unknown(value: string): boolean {
  return !value || value.includes("$") || value.startsWith("~") || /[*?]/.test(value);
}

function writeOf(path: string, base: PowerShellBase): PowerShellWrite | undefined {
  if (!path || path.includes("$") || path.startsWith("~") || /^(?:nul|con)$/i.test(path)) return undefined;
  return {
    path,
    ...(base.directory ? { directory: base.directory } : {}),
    ...(base.unresolved ? { unresolved: true } : {})
  };
}

function quote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Words and operators; quotes keep a word whole and the backtick escapes the next character. */
function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  let started = false;
  const flush = () => {
    if (started) tokens.push({ kind: "word", value: word });
    word = "";
    started = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === "'" || char === '"') {
      started = true;
      for (index += 1; index < command.length; index += 1) {
        const inner = command[index];
        if (inner === char && command[index + 1] === char) {
          word += char;
          index += 1;
        } else if (inner === char) break;
        else if (inner === "`" && char === '"' && index + 1 < command.length) word += command[++index];
        else word += inner;
      }
      continue;
    }
    if (char === "`" && index + 1 < command.length) {
      const next = command[++index];
      if (next !== "\n") {
        word += next;
        started = true;
      }
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      flush();
      continue;
    }
    if (char === "#" && !started) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
      continue;
    }
    if (char === ">") {
      // A stream number right before `>` is the descriptor, not a word.
      if (/^[1-6*]$/.test(word)) {
        word = "";
        started = false;
      } else flush();
      if (command[index + 1] === ">") index += 1;
      // `2>&1` merges streams; there is no file.
      if (command[index + 1] === "&") index += 2;
      else tokens.push({ kind: "op", value: ">" });
      continue;
    }
    const operator = ["&&", "||", "|", ";", "\n", "(", ")", "{", "}"].find((candidate) =>
      command.startsWith(candidate, index)
    );
    if (operator) {
      flush();
      tokens.push({ kind: "op", value: operator });
      index += operator.length - 1;
      continue;
    }
    word += char;
    started = true;
  }
  flush();
  return tokens;
}
