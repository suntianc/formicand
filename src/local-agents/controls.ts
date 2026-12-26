import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processKillRefusal } from "../kit/process-kill.js";
import { blockedToolCall, checkoutWriteRefusal, taskProtectedPaths } from "../runtime/agent-guard.js";
import { AgentInboxDelivery, formatAgentInboxMessage } from "../runtime/agent-inbox-delivery.js";
import { onProcessWake, startAgentWake, stopAgentWake } from "../runtime/agent-wake.js";
import { watchFiles } from "../runtime/file-watch.js";
import type { SubagentContext } from "../runtime/subagent-context.js";
import { readSubagentPause, subagentPausePath } from "../runtime/subagent-pause.js";
import { JsonlEventStore } from "../storage/event-store.js";
import { writeTargets } from "../tools/protected-call.js";

type Send = (text: string, uuid: ReturnType<typeof randomUUID>) => void;
export type LocalControls = ReturnType<typeof localControls>;

/** The runner, not the CLI, owns durable delivery, holds and write protection. */
export function localControls(context: SubagentContext, signal: AbortSignal) {
  const { workspaceRoot, taskWorkspace, taskId, runId, agentId, callId, workingDirectory } = context;
  const runRoot = join(taskWorkspace, "runs", runId);
  const directory = join(runRoot, "agents", "subagents", agentId);
  const eventsPath = join(runRoot, "run_events.jsonl");
  const inbox = new AgentInboxDelivery({ directory, taskId, runId, recipientAgentId: agentId, eventsPath });
  const events = new JsonlEventStore(eventsPath);
  const guard = taskProtectedPaths(workingDirectory);
  const receipts = new Map<string, string>();
  const refused = new Map<string, string>();
  const stop: Array<() => void> = [];
  let send: Send | undefined;
  let hold: Promise<void> | undefined;

  function report(error: unknown) {
    console.error("[formicand] 本机子助手投递或诊断失败", error instanceof Error ? error.name : "Error");
  }

  async function record(type: string, payload: Record<string, unknown>) {
    await events
      .append({
        eventId: randomUUID(),
        type,
        taskId,
        runId,
        agentId,
        callId,
        occurredAt: new Date().toISOString(),
        payload
      })
      .catch(report);
  }

  async function deliver() {
    const enqueue = send;
    if (!enqueue || signal.aborted) return;
    await inbox.deliver((message) => {
      const text = formatAgentInboxMessage(message);
      if (!text) return "discard";
      const uuid = randomUUID();
      enqueue(text, uuid);
      receipts.set(uuid, message.messageId);
      return "delivered";
    });
  }
  const pauseState = () => readSubagentPause(workspaceRoot, taskId, runId);
  async function waitForResume() {
    const paused = await pauseState();
    if (!paused) return;
    const heldSince = new Date().toISOString();
    await record("subagent.paused", { pausedAt: paused.pausedAt });
    // Match the Pi step boundary. Only an actual hold needs a recheck.
    do {
      await delay(400, undefined, { signal });
    } while (await pauseState());
    await record("subagent.resumed", { heldSince });
  }

  async function beforeTool() {
    signal.throwIfAborted();
    hold ??= waitForResume().finally(() => {
      hold = undefined;
    });
    await hold;
    signal.throwIfAborted();
  }

  async function refusal(name: string, input: unknown, cwd = workingDirectory) {
    // A shell can change where relative writes land, not which project was assigned.
    const blocked =
      processKillRefusal(name, input) ?? blockedToolCall(name, input, guard, workingDirectory, cwd);
    if (blocked) return blocked;
    const draft = Boolean(process.env.FORMICAND_DIRECT_DRAFT);
    const site = Boolean(process.env.FORMICAND_LOCAL_DEVELOPMENT);
    if (draft || site || context.role === "reviewer") {
      const other = await checkoutWriteRefusal(
        name,
        input,
        workingDirectory,
        draft || site,
        process.env.FORMICAND_DIRECT_SOURCE ?? process.env.FORMICAND_LOCAL_PROJECT,
        cwd
      );
      if (other) return other;
    }
    // External file tools bypass Pi's final symlink check.
    for (const write of writeTargets(name, input)) {
      const target = resolve(cwd, write.directory ?? "", write.path);
      try {
        await guard.assertWritableTarget(target);
      } catch (error) {
        return {
          path: write.path,
          pattern: "protected target",
          reason: error instanceof Error ? error.message : "Cannot verify the write target."
        };
      }
    }
  }

  async function refuse(
    name: string,
    id: string | undefined,
    blocked: { path: string; pattern: string; reason: string }
  ) {
    if (!id || !refused.has(id)) {
      if (id) refused.set(id, blocked.reason);
      await record("guard.write_refused", { path: blocked.path, pattern: blocked.pattern, toolName: name });
    }
    return blocked.reason;
  }
  return {
    beforeTool,
    pauseState,
    readOnlyPaths: guard.readOnlyPaths,
    refuse,
    refusalReason: (id: string) => refused.get(id),
    // Codex executes sandboxed tools without calling back for approval. Interrupt
    // that turn on pause and continue in the same thread once Maestro resumes.
    async onPause(interrupt: () => void) {
      const check = async () => {
        if (!signal.aborted && (await pauseState())) interrupt();
      };
      stop.push(
        await watchFiles([subagentPausePath(workspaceRoot, taskId, runId)], () => void check().catch(report))
      );
      await check();
    },
    denyFileTool(name: string, input: unknown, id?: string) {
      return refuse(name, id, {
        path: writeTargets(name, input).at(0)?.path ?? "",
        pattern: "role tools",
        reason: "This role has no file editing tool."
      });
    },
    async deny(name: string, input: unknown, id: string | undefined, cwd?: string) {
      const blocked = await refusal(name, input, cwd).catch((error: unknown) => {
        // A dangling or cyclic link can prevent resolving the checkout boundary.
        // Refuse consistently in PreToolUse and canUseTool, including the audit event.
        const write = writeTargets(name, input).at(0);
        if (!write) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ELOOP" && code !== "ENOTDIR") report(error);
        return {
          path: write.path,
          pattern: "unresolved target",
          reason: "Formicand could not verify the write target. Check the path and symbolic links."
        };
      });
      if (blocked) return refuse(name, id, blocked);
    },
    async start(enqueue: Send) {
      send = enqueue;
      const wake = () => void deliver().catch(report);
      await startAgentWake().catch(report);
      stop.push(onProcessWake(wake));
      const watch = await watchFiles([join(directory, "inbox-store.json")], wake).catch(report);
      if (watch) stop.push(watch);
      await deliver();
    },
    deliver,
    get pending() {
      return receipts.size;
    },
    async accepted(uuids: readonly string[]) {
      const seen = new Set<string>();
      for (const uuid of uuids) {
        const message = receipts.get(uuid);
        if (message) seen.add(message);
      }
      if (!seen.size) return;
      await inbox.acknowledgeIds(seen);
      for (const uuid of uuids) receipts.delete(uuid);
    },
    async stop() {
      send = undefined;
      for (const unsubscribe of stop) unsubscribe();
      await stopAgentWake().catch(report);
      await inbox.releaseUnconfirmed().catch(report);
    }
  };
}
