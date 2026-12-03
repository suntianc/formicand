import { dirname, resolve } from "node:path";
import { formicandDataPaths } from "./data-home.cjs";

const cwd = process.cwd();
const args = process.argv.slice(2);
async function dataCommand() {
  const action = args.shift() || "paths";
  if (!["paths", "backup", "restore"].includes(action))
    throw new Error("Usage: npm run data -- paths | backup --to PATH | restore --from PATH");
  const option = action === "backup" ? "--to" : "--from";
  if (
    action === "paths"
      ? args.length !== 0
      : args.length !== 2 || args[0] !== option || !args[1]?.trim() || args[1].startsWith("-")
  )
    throw new Error("Usage: npm run data -- paths | backup --to PATH | restore --from PATH");
  const { formicandConfigPath, readFormicandConfig } = await import("../dist/src/runtime/config.js");
  const configPath = formicandConfigPath(cwd);
  const config = readFormicandConfig(cwd);
  const paths = formicandDataPaths(process.env, config, cwd);
  if (action === "paths") {
    console.log(JSON.stringify({ ...paths, configPath }, null, 2));
    return;
  }
  const { ProjectDataRuntime } = await import("../dist/src/workspace/project-data-service.js");
  const runtime = new ProjectDataRuntime({
    config: config.projectData,
    env: process.env,
    configPath,
    dataRoot: dirname(paths.globalIndex)
  });
  try {
    const service = await runtime.service();
    const result =
      action === "backup"
        ? await service.backupTo(resolve(args[1]))
        : await service.restoreFrom(resolve(args[1]));
    console.log(JSON.stringify({ engine: service.description.engine, ...result }, null, 2));
  } finally {
    await runtime.close();
  }
}

try {
  await dataCommand();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
