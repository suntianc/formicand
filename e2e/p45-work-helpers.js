import { fixtureRequest } from "./renderer-test.js";
import { expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readTaskRecord, writeTaskRecord } from "../test/task-record-fixture.mjs";

/** Create a project that the sidebar must list independently of the default one. */
export async function createProject(page, dashboard, projectName, projectDirectory) {
  await mkdir(projectDirectory, { recursive: true });
  const response = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
    data: { projectName, projectDirectory }
  });
  if (!response.ok()) throw new Error(`project creation failed: ${response.status()}`);
  return (await response.json()).project;
}

/** Create one Main session through the public Task contract. */
export async function createTask(page, dashboard, { taskId, goal, projectId }) {
  const response = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
    data: { taskId, goal, projectId }
  });
  if (!response.ok()) throw new Error(`task creation failed: ${response.status()}`);
  return (await response.json()).task;
}

/**
 * Give a real Task the durable files a running Main would have written.
 *
 * The catalog derives Subagents from the queue and their names from the same
 * reservation records the product uses, so the sidebar test reads the real
 * projection instead of a rewritten response.
 */
export async function markTaskRunning(dashboard, { taskId, runId, subagents = [] }) {
  const task = await readTaskRecord(dashboard.workspaceRoot, taskId);
  const timestamp = new Date().toISOString();
  await writeTaskRecord(dashboard.workspaceRoot, taskId, {
    ...task,
    status: "running",
    activeRunId: runId,
    updatedAt: timestamp
  });
  const runRoot = join(dashboard.workspaceRoot, taskId, "runs", runId);
  await mkdir(runRoot, { recursive: true });
  await writeFile(join(runRoot, "run.json"), `${JSON.stringify({ createdAt: timestamp })}\n`);
  if (!subagents.length) return;
  await writeFile(
    join(runRoot, "queue.json"),
    `${JSON.stringify(
      subagents.map(({ agentId, role, state = "completed" }) => ({
        stepId: `call-${agentId}`,
        agentId,
        status: state,
        createdAt: timestamp,
        updatedAt: timestamp,
        payload: { delegation: { role } }
      })),
      null,
      2
    )}\n`
  );
}

/** Write a pending human question exactly where the Dashboard reads it. */
export async function writeHumanQuestion(
  dashboard,
  { taskId, runId, requestId = "question-1", question, options }
) {
  const directory = join(dashboard.workspaceRoot, taskId, "human", "requests");
  await mkdir(directory, { recursive: true });
  const request = {
    requestId,
    taskId,
    runId,
    question,
    ...(options ? { options } : {}),
    status: "pending",
    createdAt: new Date().toISOString()
  };
  await writeFile(join(directory, `${requestId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

/**
 * On a web phone-sized window the sidebar is a drawer behind the title-row
 * toggle. Returns that toggle once it has switched to drawer mode (the switch
 * follows a media-query event a frame after a resize), or null on wider windows.
 */
export async function sidebarDrawerToggle(page) {
  // Electron uses the content view's actual size, without a Playwright viewport.
  const width = page.viewportSize()?.width ?? (await page.evaluate(() => window.innerWidth));
  if (width >= 640) return null;
  const toggle = page.locator("#sidebar-toggle");
  await expect(toggle).toHaveAttribute("data-sidebar-mode", "drawer");
  return toggle;
}
