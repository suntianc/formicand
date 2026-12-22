import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { jobStatus, killJob, listJobs, startJob } from "../../../dist/src/tools/jobs.js";
import { LocalWorkspaceStore } from "../../../dist/src/workspace/workspace-store.js";
import type { FormicandToolContext } from "../extension.ts";
import type { RuntimeToolResult } from "../helpers.ts";

/** jobs tools depend only on explicit runtime ports. */
export function registerJobsTools(pi: ExtensionAPI, context: FormicandToolContext) {
  pi.registerTool({
    name: "grant_capabilities",
    label: "Record Project Write Access",
    description:
      "Record the user's authorization for Agents to edit the project on this Task. Reading the project or running a command in the background requires no such grant.",
    promptSnippet: "Record project write access the user granted for this Task",
    promptGuidelines: [
      "For project write access, ask first with askhuman and record only an affirmative answer.",
      "Record the reason in the user's own terms."
    ],
    parameters: Type.Object({
      projectWrite: Type.Literal(true, { description: "The user authorized Agents to edit the project." }),
      reason: Type.Optional(
        Type.String({ description: "What the user authorized this for, in their terms." })
      )
    }),
    async execute(_toolCallId, params): Promise<RuntimeToolResult> {
      const store = new LocalWorkspaceStore(context.workspaceRoot);
      const current = (await store.readTask(context.taskId)).capabilities;
      const capabilities = {
        projectWrite: params.projectWrite,
        shell: params.projectWrite,
        ...(current?.maxAttempts === undefined ? {} : { maxAttempts: current.maxAttempts }),
        grantedBy: "user" as const,
        grantedAt: new Date().toISOString(),
        ...(params.reason?.trim() ? { reason: params.reason.trim() } : {})
      };
      await store.updateTask(context.taskId, { capabilities });
      void context.updateRuntime({
        runtimeLastEvent: { type: "capabilities_granted", summary: "projectWrite,shell" }
      });
      const payload = {
        ok: true,
        capabilities,
        note: "Recorded. This takes effect for Subagents dispatched from now on."
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: payload };
    }
  });

  pi.registerTool({
    name: "start_job",
    label: "Start Job",
    description:
      "Run a long command in the background and return immediately. The job gets its own process group and its output is written to a log file, so it survives this turn, a context reset and a Maestro restart. Use this for work measured in minutes or hours — long builds, test suites, data processing — instead of waiting on bash.",
    promptSnippet: "Start a long command in the background",
    promptGuidelines: [
      "Use bash for short commands. Use this when waiting for the command would stop you from reading Subagent results or callbacks.",
      "You are told when the job exits, so do not poll check_job in a loop. Do other work, or use wait_for_subagents if nothing else is pending.",
      "A job keeps this Task from completing until it exits, which is why an abandoned job must be killed rather than forgotten."
    ],
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run in the background." }),
      cwd: Type.Optional(
        Type.String({
          description:
            "For project commands, pass the active checkout directory. Defaults to your work directory unless project write access is recorded."
        })
      )
    }),
    async execute(_toolCallId, params): Promise<RuntimeToolResult> {
      const command = params.command.trim();
      if (!command) throw new Error("start_job requires command");
      const base = await context.jobCwd();
      const cwd = params.cwd?.trim() ? resolve(base, params.cwd) : base;
      await context.checkJobWrite(command, cwd);
      const started = await startJob({
        command,
        cwd,
        directory: context.jobsDirectory,
        shell: true,
        onExit: context.jobExited
      });
      const payload = {
        ...started,
        note: "Running in the background. You will be told when it exits; read the log with check_job when you want progress before then."
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: payload };
    }
  });

  pi.registerTool({
    name: "check_job",
    label: "Check Job",
    description:
      "Report how long a job has run, how long its log has been quiet, and the tail of its output. Omit jobId to list every job on this Task. Whether a quiet job is working or wedged is your call: a training run that logs every thirty seconds and an install stuck on a prompt look identical to a clock.",
    promptSnippet: "Check a background job's progress",
    promptGuidelines: [
      "quietMs is evidence, not a verdict. Compare it with the job's own rhythm before concluding anything.",
      "You are told when a job exits, so use this to judge progress, not to wait for completion."
    ],
    parameters: Type.Object({
      jobId: Type.Optional(
        Type.String({ description: "Job to inspect. Omit to list all jobs on this Task." })
      ),
      tailBytes: Type.Optional(
        Type.Number({ description: "How much of the log tail to return. Defaults to 4000." })
      )
    }),
    async execute(_toolCallId, params): Promise<RuntimeToolResult> {
      const payload = params.jobId
        ? await jobStatus({
            directory: context.jobsDirectory,
            jobId: params.jobId,
            tailBytes: params.tailBytes ?? 4_000
          })
        : { jobs: await listJobs({ directory: context.jobsDirectory }) };
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: payload };
    }
  });

  pi.registerTool({
    name: "kill_job",
    label: "Kill Job",
    description:
      "Stop a background job: SIGTERM so it can clean up, then SIGKILL if it ignores that. The whole process group goes, so a command behind a wrapper script is not left orphaned.",
    promptSnippet: "Stop a background job",
    promptGuidelines: [
      "Read what the log shows before killing a failed job.",
      "Kill a job you no longer need rather than leaving it running: an outstanding job holds this Task open."
    ],
    parameters: Type.Object({ jobId: Type.String({ description: "Job to stop." }) }),
    async execute(_toolCallId, params): Promise<RuntimeToolResult> {
      if (!params.jobId) throw new Error("kill_job requires jobId");
      const payload = await killJob({ directory: context.jobsDirectory, jobId: params.jobId });
      return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: payload };
    }
  });
}
