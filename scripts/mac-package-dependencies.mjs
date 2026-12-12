import { readdir, unlink } from "node:fs/promises";
import { join, relative } from "node:path";

// These SDKs ship compiled JS alongside the original TypeScript. Other packages
// (notably Pi) may load TS at runtime. Paths here use npm's forward slashes.
export function macDependencySource(path) {
  return /(?:^|\/)node_modules\/(?:openai|@anthropic-ai\/sdk|zod)\/src\/.*\.tsx?$/.test(path);
}

export default async function packageMacDependencies({ appOutDir }) {
  const { archiveDependencies } = await import("./package-dependencies.mjs");
  const app = join(appOutDir, "Formicand.app/Contents/Resources/app");
  const modules = join(app, "node_modules");
  for (const entry of await readdir(modules, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    if (/\.d\.[cm]?ts$/.test(entry.name) || macDependencySource(relative(app, file).replaceAll("\\", "/")))
      await unlink(file);
  }
  await archiveDependencies(modules);
}
