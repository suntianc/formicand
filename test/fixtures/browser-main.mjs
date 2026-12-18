import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function runBrowserMain({
  executable,
  root,
  project,
  workspace,
  provider,
  supportsImages,
  prompt
}) {
  const configPath = join(root, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      baseUrl: provider.baseUrl,
      apiKey: "local-browser-fixture",
      model: "fixture",
      supportsImages,
      reasoningEffort: "off",
      supportsReasoningEffort: false
    })
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(FORMICAND_|PI_)/.test(name))
  );
  const pending = exec(process.execPath, ["scripts/start-pi.mjs", "--print", "--mode", "json", prompt], {
    cwd: resolve("."),
    timeout: 45000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...env,
      HOME: root,
      CFFIXED_USER_HOME: root,
      FORMICAND_CONFIG: configPath,
      FORMICAND_PROJECT_DIR: project,
      FORMICAND_WORKSPACE: workspace,
      FORMICAND_AGENT_LAUNCH: "1",
      FORMICAND_TASK_ID: "browser-task",
      FORMICAND_RUN_ID: "browser-run",
      FORMICAND_BROWSER_EXECUTABLE: executable,
      PI_CODING_AGENT_DIR: join(root, "pi"),
      FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
      FORMICAND_DISABLE_SESSION_TITLES: "1",
      PI_OFFLINE: "1"
    }
  });
  pending.child.stdin.end();
  return pending;
}
