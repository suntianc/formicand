import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Pi discovers this entry; feature registrations and runtime state live in separate modules. */
export default async function formicand(pi: ExtensionAPI) {
  if (
    process.env.FORMICAND_PI_LAUNCHER_PID !== String(process.ppid) ||
    !process.env.FORMICAND_TASK_ID ||
    !process.env.FORMICAND_RUN_ID ||
    !process.env.FORMICAND_WORKSPACE
  )
    return;
  const { default: registerFormicandExtension } = await import("../runtime/extension.ts");
  return registerFormicandExtension(pi);
}
