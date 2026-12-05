import { createPackage, extractFile } from "@electron/asar";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { createRequire } from "node:module";
import { buildWindowsCodeUpdate } from "./windows-code-package.mjs";

// These packages publish their JS entry points through Node's exports map.
// Keep the Pi installation, native libraries and tools reached by OS paths on disk.
const archivedPackages = [
  "@anthropic-ai/sdk",
  "@aws-sdk/core",
  "@aws-sdk/nested-clients",
  "@babel/runtime",
  "@smithy/core",
  "hono",
  "openai",
  "typebox",
  "zod",
  "zod-to-json-schema"
];

function archiveTarget(target) {
  if (typeof target === "string")
    return target.startsWith("./") && target !== "./package.json"
      ? "./package.asar/" + target.slice(2)
      : target;
  if (Array.isArray(target)) return target.map(archiveTarget);
  if (target === null) return null;
  return Object.fromEntries(Object.entries(target).map(([key, value]) => [key, archiveTarget(value)]));
}

export async function archivePackage(modules, name) {
  const source = join(modules, name);
  const entries = await readdir(source);
  // Keep package-local dependencies in their original Node lookup scope.
  if (entries.includes("node_modules")) return;
  const archive = join(source, "package.asar");
  const stage = await mkdtemp(join(modules, ".formicand-asar-"));
  try {
    // Publish the archive, then its entry points, before removing loose files.
    // A retry uses the original manifest inside the archive at any of these stages.
    if (!entries.includes("package.asar")) {
      const temporary = join(stage, "package.asar");
      await createPackage(source, temporary);
      await rename(temporary, archive);
    }
    const manifest = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
    if (manifest.name !== name || !manifest.exports) throw new Error(`Invalid package exports in ${name}`);
    manifest.exports = archiveTarget(manifest.exports);
    for (const key of ["main", "module", "types", "typings"]) {
      if (manifest[key]) manifest[key] = "./package.asar/" + manifest[key].replace(/^\.\//, "");
    }
    await writeFile(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    await rename(join(stage, "package.json"), join(source, "package.json"));
    for (const item of entries) {
      if (
        item === "package.json" ||
        item === "package.asar" ||
        /^(?:licen[cs]e|notice)(?:$|[.-])/i.test(item)
      )
        continue;
      // The SDK's standalone migration CLI invokes system Node and reads its adjacent JSON.
      if (name === "@anthropic-ai/sdk" && item === "bin") continue;
      await rm(join(source, item), { recursive: true });
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export default async function archiveWindowsDependencies(context) {
  const { appOutDir } = context;
  const modules = join(appOutDir, "resources", "app", "node_modules");
  // Resolve from the shipped desktop, and refuse a dependency found only in the build checkout.
  const fromApp = createRequire(join(modules, "..", "desktop", "release-updates.cjs"));
  if (!fromApp.resolve("electron-updater").startsWith(modules + sep))
    throw new Error("The Windows installation is missing electron-updater. Restore the locked dependencies.");
  for (const name of archivedPackages) await archivePackage(modules, name);
  await buildWindowsCodeUpdate(context);
}
