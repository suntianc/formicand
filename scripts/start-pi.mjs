import { reportCliStartupError } from "./cli-startup-error.mjs";

try {
  if (
    process.env.FORMICAND_AGENT_LAUNCH !== "1" ||
    !process.env.FORMICAND_TASK_ID ||
    !process.env.FORMICAND_RUN_ID ||
    !process.env.FORMICAND_WORKSPACE
  )
    throw new Error("Start an Agent from the Formicand desktop or Web backend.");
  const args = process.argv.slice(2);
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  if (
    !options.some(
      (arg, index) =>
        arg === "--print" ||
        arg === "-p" ||
        (arg === "--mode" && ["rpc", "json"].includes(options[index + 1]))
    )
  )
    throw new Error("The Agent launcher requires a backend RPC or one-shot run.");
  delete process.env.FORMICAND_AGENT_LAUNCH;
  process.env.FORMICAND_PI_LAUNCHER_PID = String(process.pid);
  const { startPi } = await import("./start-pi-runtime.mjs");
  await startPi();
} catch (error) {
  reportCliStartupError(error);
  process.exitCode = 1;
}
