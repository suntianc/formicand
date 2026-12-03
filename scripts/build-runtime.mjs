import ts from "typescript";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { cleanCompiled } from "./clean-compiled.mjs";

// Compile the backend and the shared Agent runtime.
await cleanCompiled();
// Older builds copied the retired Python runtime outside TypeScript's output set.
await rm(resolve("dist/src/tools/science"), { recursive: true, force: true });
execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], {
  stdio: "inherit"
});

await rm(resolve("dist/cli-ui-manifest.json"), { force: true });
const { preflightCliShell } = await import("./cli-shell-compatibility.mjs");
for (const target of preflightCliShell().targets) {
  let shellSource = await readFile(new URL(target.targetURL), "utf8");
  for (const span of [...target.spans].sort((a, b) => b.start - a.start))
    shellSource = shellSource.slice(0, span.start) + span.replacement + shellSource.slice(span.end);
  if (
    ts.createSourceFile(target.targetURL, shellSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      .parseDiagnostics.length
  )
    throw new Error("SDK shell projections produced invalid JavaScript");
}
