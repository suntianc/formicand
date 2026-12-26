import { join } from "node:path";
import { fixtureBackend, json, run } from "./local-agent.mjs";
import { LocalWorkspaceStore } from "../../dist/src/workspace/workspace-store.js";

// Let the test terminate the entire backend after it has launched the runner.
const root = process.argv[2];
const workspaceRoot = join(root, "workspace");
const configPath = join(root, "data", "config.json");
const backend = fixtureBackend({
  workspaceRoot,
  project: join(root, "project"),
  taskRoot: join(workspaceRoot, "task"),
  configPath,
  config: await json(configPath),
  store: new LocalWorkspaceStore(workspaceRoot),
  ports: { leaseMs: 1000 }
});
await backend.start();
process.send(await backend.dispatch({ ...run, role: "executor", task: "hold" }));
process.on("message", () => {});
