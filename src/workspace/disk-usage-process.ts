import { getPriority, setPriority } from "node:os";
import { measureData, measureScratch, removeFolder } from "./disk-usage.js";

/** Reads or deletes a great many files for the backend, behind everything else on this computer. */
export type DiskRequest =
  | { home: string; workspaceRoot: string }
  | { task: string; sizes: boolean }
  /** `attached`: ends with the process that asked, which holds its input open. */
  | { remove: string; attached?: boolean };
export type DiskAnswer = { result: unknown } | { error: string };

function run(request: DiskRequest) {
  if ("home" in request) return measureData(request.home, request.workspaceRoot);
  if ("task" in request) return measureScratch(request.task, request);
  return removeFolder(request.remove);
}

// Electron would show an `.asar` file an Agent downloaded as a folder: no size, and never deleted.
Object.assign(process, { noAsar: true });
const BEHIND = 10;
// Only an administrator may raise a priority that is lower already.
if (getPriority() < BEHIND) setPriority(BEHIND);
const request = JSON.parse(process.argv[2]) as DiskRequest;
const attached = "attached" in request && request.attached;
if (attached) process.stdin.once("end", () => process.exit(1)).resume();
const answer = await run(request).then(
  (result): DiskAnswer => ({ result: result ?? null }),
  (error: unknown): DiskAnswer => ({ error: error instanceof Error ? error.message : String(error) })
);
process.stdout.write(JSON.stringify(answer));
if (attached) process.stdin.pause();
