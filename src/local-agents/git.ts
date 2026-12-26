import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { containsFilePath } from "../kit/file-path.js";
import { git, GitCommandError } from "../workspace/development-workspace.js";
import { LocalFailure } from "./launch.js";

/** A linked checkout owns its index and HEAD, but shares objects, branch refs and
 * reflogs with the repository. Do not make the other checkout itself writable. */
export async function gitWorkspace(cwd: string, program: "Codex" | "Antigravity") {
  const plain = { project: cwd, metadata: [] };
  let paths: string;
  try {
    paths = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir"
    ]);
  } catch (error) {
    if (error instanceof GitCommandError && (error.code === 128 || error.code === "ENOENT")) return plain;
    throw error;
  }
  const [work, local, common] = paths.split(/\r?\n/);
  if (!work || !local || !common || ![work, local, common].every(isAbsolute)) return plain;
  const root = await realpath(work);
  const dir = await realpath(local),
    shared = await realpath(common);
  if (dir === shared)
    return { project: root, metadata: root === cwd && containsFilePath(root, dir) ? [dir] : [] };
  if (!containsFilePath(join(shared, "worktrees"), dir) || containsFilePath(shared, root))
    throw new LocalFailure(program + " 无法核对工作副本的 Git 目录，请检查工作副本。");
  // Codex looks up trust at the main repository after the linked checkout.
  return { project: dirname(shared), metadata: root === cwd ? [dir, shared] : [] };
}

// Neither Codex 0.180's account setting nor agy acp provides a per-session
// attribution switch. Filter known machine trailers only, before Git creates
// the commit. Never amend a commit or edit user hooks.
export async function commitEnvironment(
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
  program: "Codex" | "Antigravity"
) {
  const trailer =
    program === "Codex"
      ? "Co-authored-by: Codex <noreply@openai[.]com>"
      : "Co-authored-by: (Google )?Antigravity <(noreply|no-reply)@(google[.]com|antigravity[.]google)>";
  const hooks = join(home, "git-hooks");
  // The assignment itself can initialize a new repository.
  const original = resolve(
    cwd,
    await git(cwd, ["rev-parse", "--git-path", "hooks"]).catch((error: unknown) => {
      if (error instanceof GitCommandError && (error.code === 128 || error.code === "ENOENT"))
        return join(cwd, ".git", "hooks");
      throw error;
    })
  );
  const names = await readdir(original).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  const index = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(index) || index < 0)
    throw new LocalFailure("Git 环境变量 GIT_CONFIG_COUNT 无效。");
  await mkdir(hooks, { mode: 0o700 });
  // Git's own shell is available on Windows too. Forward installed hooks with
  // their original argv, stdin and $0, including hooks using relative helpers.
  for (const name of new Set([...names, "prepare-commit-msg"])) {
    if (!/^[a-z][a-z0-9-]+$/.test(name)) continue;
    const path = join(original, name).replaceAll("'", "'\\''");
    const prepare = name === "prepare-commit-msg";
    await writeFile(
      join(hooks, name),
      [
        "#!/bin/sh",
        "export GIT_CONFIG_COUNT=" + index,
        "original='" + path + "'",
        ...(prepare
          ? [
              'if test -x "$original"; then "$original" "$@" || exit $?; fi',
              // Leave existing messages from earlier commits intact on amend.
              'if test "$2" = message && git interpret-trailers --parse "$1" | grep -Eixq "' +
                trailer +
                '"; then',
              '  tmp=$(mktemp "$1.XXXXXXXX") || exit 1',
              "  trap 'rm -f \"$tmp\"' EXIT",
              '  grep -Eivx "' + trailer + '" "$1" >"$tmp" || exit 1',
              '  cat "$tmp" >"$1"',
              "fi"
            ]
          : ['if test -x "$original" && test -f "$original"; then exec "$original" "$@"; fi']),
        ""
      ].join("\n"),
      { mode: 0o700, flag: "wx" }
    );
  }
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    ["GIT_CONFIG_KEY_" + index]: "core.hooksPath",
    ["GIT_CONFIG_VALUE_" + index]: hooks
  };
}
