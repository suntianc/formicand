import type { ServerResponse } from "node:http";
import type { Updater, UpdateStatus } from "../src/kit/install/updater.js";
import type { Brain, BrainEvent } from "./brain/brain.js";
import type { Device } from "./devices.js";
import type { LinkServer } from "./link-server.js";
import type { JobCard, NodeJobs } from "./node-jobs.js";
import type { Output, Outputs } from "./outputs.js";
import type { Proposal, Proposals } from "./proposals.js";

/** What the event stream carries besides the brain's own events. */
export type ServiceEvent =
  | { type: "proposal"; proposal: Proposal }
  | { type: "proposal-closed"; id: string; approved: boolean }
  | ({ type: "update" } & UpdateStatus)
  /** A paired device came online, went offline, was added or removed. */
  | { type: "devices"; devices: DeviceView[] }
  /** The jobs she sent to the owner's computers; then each as it changes, and one that never got there. */
  | { type: "jobs"; jobs: JobCard[] }
  | { type: "job"; job: JobCard }
  | { type: "job-gone"; job: string }
  /** The files she made for the owner. */
  | { type: "outputs"; outputs: Output[] };

/** A paired device as clients see it. */
export type DeviceView = Omit<Device, "publicKey" | "reach"> & { online: boolean };

/** Everything the stream reports on. */
export interface EventSources {
  brain: Brain;
  proposals: Proposals;
  updater: Updater;
  link: LinkServer;
  deviceViews: () => DeviceView[];
  jobs: NodeJobs;
  outputs: Outputs;
}

/**
 * The brain's events as they happen, one JSON object per line, starting with
 * its state, where updates stand, the devices, the jobs and the files she
 * made, then each of these as it changes and proposals as they are made and
 * answered. The stream stays open until the caller leaves.
 */
export function streamEvents(
  { brain, proposals, updater, link, deviceViews, jobs, outputs }: EventSources,
  response: ServerResponse
) {
  response.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store"
  });
  const write = (event: BrainEvent | ServiceEvent) => response.write(`${JSON.stringify(event)}\n`);
  const proposed = (proposal: Proposal) => write({ type: "proposal", proposal });
  const closed = ({ id, approved }: { id: string; approved: boolean }) =>
    write({ type: "proposal-closed", id, approved });
  const updated = (update: UpdateStatus) => write({ type: "update", ...update });
  const present = () => write({ type: "devices", devices: deviceViews() });
  const moved = (job: JobCard) => write({ type: "job", job });
  const gone = (job: string) => write({ type: "job-gone", job });
  const made = (list: Output[]) => write({ type: "outputs", outputs: list });
  write({ type: "state", ...brain.status() });
  updated(updater.status());
  present();
  write({ type: "jobs", jobs: jobs.cards() });
  made(outputs.list());
  brain.on("event", write);
  proposals.on("proposal", proposed);
  proposals.on("closed", closed);
  updater.on("change", updated);
  link.on("presence", present);
  jobs.on("job", moved);
  jobs.on("gone", gone);
  outputs.on("change", made);
  response.once("close", () => {
    brain.off("event", write);
    proposals.off("proposal", proposed);
    proposals.off("closed", closed);
    updater.off("change", updated);
    link.off("presence", present);
    jobs.off("job", moved);
    jobs.off("gone", gone);
    outputs.off("change", made);
  });
}
