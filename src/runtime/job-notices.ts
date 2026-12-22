import { killJob, listJobs, type JobStatus } from "../tools/jobs.js";
import type { InboxStore } from "./scheduler.js";

/**
 * Tell Main about every background job of its Run that has ended.
 *
 * A finished job is Main's cue to decide what comes next, so it arrives the
 * way a Subagent's result does: as a message in Main's Inbox, which wakes Main.
 * The message id comes from the job, so a job is reported once however many
 * processes look at it; `reported` only spares a caller that polls often from
 * reading the Inbox again for jobs it has already reported. A command that
 * never started is not reported here: start_job already returned that error.
 *
 * Returns how many jobs are still running and how many reports were queued.
 */
export async function reportFinishedJobs(input: {
  jobsDirectory: string;
  inbox: InboxStore;
  reported?: Set<string>;
}): Promise<{ running: number; queued: number }> {
  // A jobs folder that does not exist yet lists as empty; a failed read is
  // not taken for "no running jobs".
  const jobs = await listJobs({ directory: input.jobsDirectory });
  let running = 0;
  const ended: JobStatus[] = [];
  for (const job of jobs) {
    if (job.state === "running") running += 1;
    else if (!job.spawnError && !input.reported?.has(job.jobId)) ended.push(job);
  }
  if (ended.length === 0) return { running, queued: 0 };
  const known = new Set((await input.inbox.list("main")).map((message) => message.messageId));
  let queued = 0;
  for (const job of ended) {
    const messageId = `job-finished-${job.jobId}`;
    if (!known.has(messageId)) {
      await input.inbox.enqueue({
        messageId,
        recipientAgentId: "main",
        kind: "external_event",
        eventId: `event-job-${job.jobId}`,
        // Below a Subagent question, above an ordinary callback: a finished job
        // is usually what Main's next decision depends on.
        priority: 10,
        state: "ready",
        payload: {
          type: "job.finished",
          jobId: job.jobId,
          command: job.command,
          exitCode: job.exitCode,
          signal: job.signal,
          elapsedMs: job.elapsedMs,
          logPath: job.logPath,
          tail: job.tail,
          // A job whose parent was gone when it ended has no exit status.
          ...(job.note ? { note: job.note } : {})
        },
        createdAt: new Date().toISOString()
      });
      queued += 1;
    }
    input.reported?.add(job.jobId);
  }
  return { running, queued };
}

/**
 * End every background job of a Run because the person stopped its work.
 *
 * The report goes first, under the id its own end would be reported by, so
 * the end of the job does not wake Main again.
 */
export async function stopJobs(input: { jobsDirectory: string; inbox: InboxStore }): Promise<void> {
  const jobs = await listJobs({ directory: input.jobsDirectory });
  await Promise.all(
    jobs
      .filter((job) => job.state === "running")
      .map(async ({ jobId, command, logPath }) => {
        await input.inbox.enqueue({
          messageId: `job-finished-${jobId}`,
          recipientAgentId: "main",
          kind: "external_event",
          eventId: `event-job-${jobId}`,
          priority: 10,
          state: "ready",
          payload: {
            type: "job.finished",
            jobId,
            command,
            logPath,
            stopped: true,
            note: "stopped by the user"
          },
          createdAt: new Date().toISOString()
        });
        await killJob({ directory: input.jobsDirectory, jobId });
      })
  );
}
