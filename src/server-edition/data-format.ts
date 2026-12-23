import { dirname } from "node:path";
import { dataHomeVersion, installedEnvironment, installedPaths } from "../../scripts/data-home.cjs";
import { readFormicandConfig } from "../runtime/config.js";
import { localIndexVersion } from "../storage/local-index.js";
import { resolveProjectDataConfig, storedProjectDataVersion } from "../storage/project-data/config.js";

/**
 * The versions of what a start changes for good and an older Formicand then
 * refuses to open, so that an update is not gone back from once they moved
 * (abandonTrial in setup.ts). Whatever else comes to be like that belongs here.
 */
export async function dataFormat(appRoot: string, home: string): Promise<string> {
  const paths = installedPaths(appRoot, home);
  const env = { ...process.env, ...installedEnvironment(paths) };
  const projectData = resolveProjectDataConfig({
    config: readFormicandConfig(appRoot, env).projectData,
    env,
    configPath: paths.configPath,
    dataRoot: dirname(paths.globalIndex)
  });
  return [
    (await dataHomeVersion(home))?.formatVersion,
    await localIndexVersion(paths.workspaceRoot),
    await storedProjectDataVersion(projectData)
  ].join("/");
}
