import { getPriority, setPriority } from "node:os";
import { measureData, measureScratch, removeFolder } from "./disk-usage.js";

/** Reads or deletes a great many files for the backend, behind everything else on this computer. */
export type DiskRequest =
  { home: string; workspaceRoot: string } | { task: string; sizes: boolean } | { remove: string };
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
const answer = await run(JSON.parse(process.argv[2]) as DiskRequest).then(
  (result): DiskAnswer => ({ result: result ?? null }),
  (error: unknown): DiskAnswer => ({ error: error instanceof Error ? error.message : String(error) })
);
process.stdout.write(JSON.stringify(answer));
