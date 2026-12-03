import { join } from "node:path";
import { AgentProcessHost, agentProcessDirectory } from "../../dist/src/runtime/agent-process.js";
import { LocalWorkspaceStore } from "../../dist/src/workspace/workspace-store.js";

export async function spawnMainProcess(input) {
  const host = new AgentProcessHost({
    workspaceRoot: input.workspaceRoot,
    harnessRoot: input.harnessRoot,
    env: { ...process.env, ...input.env },
    // The Run is projected by whichever backend adopts the exit.
    onExit: () => {}
  });
  // The supervisor decides about Main only; delegated processes in the same
  // run directory belong to the backend that launched them.
  const live = await host.adopt({ taskId: input.taskId, runId: input.runId, roles: ["main"] });
  const running = live.find((record) => record.role === "main");
  if (running) {
    // Reuse is a decision, not a takeover: this host keeps no observer for a
    // process it did not start.
    host.close();
    return running;
  }
  const task = await new LocalWorkspaceStore(input.workspaceRoot).readTask(input.taskId);
  const directory = agentProcessDirectory(input.workspaceRoot, input.taskId, input.runId, "main", "main");
  return host.launch({
    taskId: input.taskId,
    runId: input.runId,
    callId: input.runId,
    agentId: "main",
    role: "main",
    workingDirectory: input.harnessRoot,
    projectDirectory: task.projectDirectory ?? join(input.workspaceRoot, input.taskId),
    sessionDirectory: join(input.workspaceRoot, input.taskId, "sessions", "main", "pi"),
    resultPath: join(directory, "process-result.json"),
    mode: "resident",
    sessionArgs: ["--continue"]
  });
}
