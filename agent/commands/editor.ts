import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestInputError } from "../../src/kit/request-input-error.js";
import { findExecutable } from "../../src/kit/executable.js";

/** The owner's editor, or one the system is likely to have. */
async function editorCommand(env: NodeJS.ProcessEnv): Promise<string> {
  const chosen = env.VISUAL?.trim() || env.EDITOR?.trim();
  if (chosen) return chosen;
  if (process.platform === "win32") return "notepad";
  for (const name of ["nano", "vim", "vi"]) if (await findExecutable(name, env)) return name;
  throw new RequestInputError("没有找到文本编辑器，请设置环境变量 EDITOR，或改用 --file 从文件读入");
}

/**
 * Let the owner edit a text in their editor and save what they wrote; false
 * when they changed nothing. Only this user can read the file meanwhile, and
 * it stays, with its place told, when what is in it cannot be saved.
 */
export async function editText(
  before: string,
  env: NodeJS.ProcessEnv,
  save: (text: string) => Promise<void>
): Promise<boolean> {
  const editor = await editorCommand(env);
  const folder = await mkdtemp(join(tmpdir(), "queen-"));
  const file = join(folder, "queen.md");
  let keep = false;
  try {
    await writeFile(file, before, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      // The setting may hold arguments, as in "code --wait", so a shell reads it.
      const child = spawn(`${editor} "${file}"`, { shell: true, stdio: "inherit", env });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new RequestInputError(`编辑器没有正常退出（${editor}），没有改动`));
      });
    });
    const after = (await readFile(file, "utf8")).trim();
    if (after === before.trim()) return false;
    keep = true;
    try {
      await save(after);
    } catch (error) {
      if (!(error instanceof RequestInputError)) throw error;
      throw new RequestInputError(`${error.message}。没有保存，你写的内容留在 ${file}`);
    }
    keep = false;
    return true;
  } finally {
    if (!keep) await rm(folder, { recursive: true, force: true });
  }
}
