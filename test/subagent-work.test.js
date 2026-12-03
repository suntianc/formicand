import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasUnfinishedSubagentWork } from "../dist/src/runtime/subagent-work.js";

test("unfinished Subagent work is not reported as none when its records cannot be read", async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "formicand-subagent-work-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const input = { workspaceRoot, taskId: "task", runId: "run" };
  const runRoot = join(workspaceRoot, "task", "runs", "run");
  // A Run that has written nothing yet has nothing unfinished.
  assert.equal(await hasUnfinishedSubagentWork(input), false);
  // A process record cut off mid-write names no process.
  await mkdir(join(runRoot, "agents", "subagents", "worker"), { recursive: true });
  await writeFile(join(runRoot, "agents", "subagents", "worker", "process.json"), '{"settled');
  assert.equal(await hasUnfinishedSubagentWork(input), false);
  // A queue that cannot be read fails the check instead of reading as empty.
  await mkdir(join(runRoot, "queue.json"));
  await assert.rejects(hasUnfinishedSubagentWork(input));
});
