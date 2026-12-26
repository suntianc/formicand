import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeTaskRecord } from "../test/task-record-fixture.mjs";

// The dashboard reads a completed test turn from disk and serves each
// requested detail exactly as it would on reopening a real conversation.
export async function writeToolHistory(dashboard, { taskId, runId, prompt, answer, calls }) {
  const runDir = join(dashboard.workspaceRoot, taskId, "runs", runId);
  const contextDir = join(dashboard.workspaceRoot, taskId, "agents", "main", "context");
  await mkdir(runDir, { recursive: true });
  await mkdir(contextDir, { recursive: true });
  const createdAt = "2026-11-23T00:00:00Z";
  const time = Date.parse(createdAt);
  await writeFile(join(runDir, "run.json"), JSON.stringify({ createdAt }));
  const user = { role: "user", id: "u1", content: prompt, timestamp: time + 1000 };
  const content = calls.map((call, i) => ({
    type: "toolCall",
    id: call.id ?? `call-${i}`,
    name: call.name,
    arguments: call.arguments
  }));
  const reply = { role: "assistant", timestamp: time + 2000, stopReason: "toolUse", content };
  let now = time + 2000;
  const events = [
    { type: "turn_start" },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_end", message: reply }
  ];
  for (const [i, part] of content.entries()) {
    const call = { toolCallId: part.id, toolName: part.name };
    events.push({
      type: "tool_execution_start",
      ...call,
      args: part.arguments,
      occurredAt: new Date(now).toISOString()
    });
    now += calls[i].durationMs ?? 800;
    events.push({
      type: "tool_execution_end",
      ...call,
      result: calls[i].rawResult,
      isError: calls[i].isError === true,
      occurredAt: new Date(now).toISOString()
    });
  }
  const finalMessage = {
    role: "assistant",
    id: "a1",
    timestamp: now + 2000,
    content: [{ type: "text", text: answer }],
    stopReason: "stop"
  };
  events.push(
    { type: "turn_end", message: { role: "assistant", timestamp: now, stopReason: "toolUse" } },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant", timestamp: now + 1000, content: [] } },
    { type: "message_end", message: finalMessage },
    { type: "turn_end", message: finalMessage }
  );
  await writeFile(join(runDir, "runtime-output.log"), `${events.map(JSON.stringify).join("\n")}\n`);
  await writeFile(join(contextDir, "messages.json"), JSON.stringify([user, finalMessage]));
  await writeTaskRecord(dashboard.workspaceRoot, taskId, {
    taskId,
    goal: prompt,
    projectId: dashboard.projectId,
    status: "completed",
    activeRunId: runId,
    createdAt,
    updatedAt: new Date(finalMessage.timestamp).toISOString()
  });
}
