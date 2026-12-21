import ts from "typescript";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { cleanCompiled } from "./clean-compiled.mjs";

// Compile the backend and the shared Agent runtime.
await cleanCompiled();
// Older builds copied the retired Python runtime outside TypeScript's output set.
await rm(resolve("dist/src/tools/science"), { recursive: true, force: true });
execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"], {
  stdio: "inherit"
});
// Both the desktop backend and the standalone Queen ship the shared kit.
await cp("src/kit/attachments/fonts", "dist/src/kit/attachments/fonts", { recursive: true });
await cp("src/kit/search", "dist/src/kit/search", { recursive: true });
// Each build is told apart from the last, so an App can tell a backend left running by an older one.
await writeFile(resolve("dist/src/build.json"), `${JSON.stringify({ build: randomUUID() })}\n`);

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
