import { join, sep } from "node:path";
import { createRequire } from "node:module";
import { buildWindowsCodeUpdate } from "./windows-code-package.mjs";
import { archiveDependencies } from "./package-dependencies.mjs";

export default async function archiveWindowsDependencies(context) {
  const { appOutDir } = context;
  const modules = join(appOutDir, "resources", "app", "node_modules");
  // Resolve from the shipped desktop, and refuse a dependency found only in the build checkout.
  const fromApp = createRequire(join(modules, "..", "desktop", "release-updates.cjs"));
  if (!fromApp.resolve("electron-updater").startsWith(modules + sep))
    throw new Error("The Windows installation is missing electron-updater. Restore the locked dependencies.");
  await archiveDependencies(modules);
  await buildWindowsCodeUpdate(context);
}
