import { dirname, isAbsolute, resolve } from "node:path";
import { containsFilePath } from "../../dist/src/kit/file-path.js";
import { resolveFileTarget } from "../../dist/src/tools/file-path.js";
import {
  formicandInstallRoot,
  protectedInstallRoot,
  configuredProtectedPaths,
  type ProtectedPaths
} from "../../dist/src/tools/protected-paths.js";
import {
  writeTargets,
  protectedCallRefusal,
  type ProtectedCallRefusal
} from "../../dist/src/tools/protected-call.js";
import { installRefusal, privateDataRefusal } from "../../dist/src/tools/private-data.js";
import { installedSkillRootNow } from "../../dist/src/runtime/skill-registry.js";

/**
 * The protected-path guard both process roles use at the tool-call boundary.
 *
 * Main and a delegated process run in different project directories but apply
 * the same rule: the Formicand runtime and the installed skills are never a
 * write target.
 */
export function taskProtectedPaths(projectDirectory: string): ProtectedPaths {
  // Installed skills are readable (see private-data) but are the user's
  // configuration, so a file tool never writes them.
  return configuredProtectedPaths(projectDirectory, process.env, [
    protectedInstallRoot(formicandInstallRoot()),
    installedSkillRootNow()
  ]);
}

/**
 * The refusal for one tool call, or undefined when the call names neither
 * Formicand's own data nor its program, and writes nothing protected.
 */
export function blockedToolCall(
  toolName: string,
  input: unknown,
  guard: ProtectedPaths,
  projectDirectory: string
): ProtectedCallRefusal | undefined {
  return (
    privateDataRefusal(input) ??
    installRefusal(input, formicandInstallRoot(), projectDirectory) ??
    protectedCallRefusal(toolName, input, guard, projectDirectory)
  );
}

/** A draft and a development have different depths under developmentRoot.
 * Use the same static targets as the existing shell guard. Pi's own file
 * operations recheck the destination after expanding aliases and links. */
export async function checkoutWriteRefusal(
  toolName: string,
  input: unknown,
  directory: string,
  draft: boolean,
  originalProject?: string,
  cwd = directory
): Promise<ProtectedCallRefusal | undefined> {
  const root = draft ? dirname(dirname(directory)) : dirname(directory);
  const rejects = (path: string, base: string, allowed: string, original?: string) =>
    !containsFilePath(allowed, path) &&
    (containsFilePath(base, path) || (!!original && containsFilePath(original, path)));
  for (const write of writeTargets(toolName, input)) {
    if (write.unresolved && !isAbsolute(write.path)) continue;
    const target = resolve(cwd, write.directory ?? "", write.path);
    if (
      rejects(target, root, directory, originalProject) ||
      rejects(
        await resolveFileTarget(target),
        await resolveFileTarget(root),
        await resolveFileTarget(directory),
        originalProject && (await resolveFileTarget(originalProject))
      )
    )
      return {
        path: write.path,
        pattern: "inactive checkout",
        reason: "请先切换到要修改的草稿或开发记录。当前写入目录为 " + directory + "。"
      };
  }
}
