import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { installCliSourceHooks, preflightCliShell } from "./cli-shell-compatibility.mjs";
import { reportCliStartupError } from "./cli-startup-error.mjs";

// An ordinary entry keeps the hook local, without inheritable preload flags.
try {
  const executable = process.argv[2];
  const entryURL = pathToFileURL(realpathSync(executable)).href;
  installCliSourceHooks(preflightCliShell().targets);
  process.argv = [process.execPath, executable, ...process.argv.slice(3)];
  // The heap limit already applies here. Code that hands process.execArgv to a Worker would be refused:
  // Node accepts no V8 flags there.
  process.execArgv = [];
  await import(entryURL);
} catch (error) {
  reportCliStartupError(error);
  process.exitCode = 1;
}
