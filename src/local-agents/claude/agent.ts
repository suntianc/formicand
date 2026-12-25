// Adapted from Paseo 41b6cfdc providers/claude/agent.ts (Apache-2.0, Copyright
// (c) 2025-present Mohamed Boudra) and T3 Code 450315e7 ClaudeAdapter.ts (MIT).
// One durable Formicand work item owns one query and may steer it while it runs.
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SDKUserMessage, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "../../kit/is-record.js";
import type { LocalControls } from "../controls.js";
import type { LocalEvents } from "../events.js";
import { LocalFailure, NEW_WORK, saveLocalSession, type LocalLaunch, type LocalSession } from "../launch.js";
import { untilAborted } from "../probe.js";
import type { LocalTools } from "../tools.js";
import { ClaudeBackgroundWork } from "./background-work.js";
import { claudeError, exhausted, usageLimit } from "./errors.js";
import { createAsyncMessageInput } from "./input.js";
import { ClaudeMessages, contentText, echoedPromptUuids } from "./messages.js";
import { claudePermissions } from "./permissions.js";
import { openClaude } from "./query.js";

// Claude does not automatically load AGENTS.md. With settingSources off, supply
// the project's CLAUDE.md too, without importing a user's home or hooks.
async function projectInstructions(cwd: string, inherit: boolean) {
  const parts = new Map<string, string>();
  for (const name of inherit ? ["AGENTS.md"] : ["AGENTS.md", "CLAUDE.md"]) {
    const path = join(cwd, name);
    try {
      const file = await lstat(path);
      // Large instructions and links stay accessible via the normal file tools.
      if (!file.isFile() || file.size > 32_768) continue;
      const text = (await readFile(path, "utf8")).trim();
      if (text && !parts.has(text)) parts.set(text, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return [...parts].map(([text, name]) => "Project instructions from " + name + ":\n" + text);
}

export async function runClaude(input: {
  launch: LocalLaunch;
  executablePath: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  sessionDirectory: string;
  original?: LocalSession;
  brief: string;
  tools: LocalTools;
  controls: LocalControls;
  events: LocalEvents;
  signal: AbortSignal;
}) {
  const { launch, original, tools, controls, events, signal } = input;
  const { model, effort } = launch;
  const stream = createAsyncMessageInput<SDKUserMessage>();
  const history = new ClaudeMessages(events, model);
  const background = new ClaudeBackgroundWork();
  const initial = randomUUID();
  // A replay acknowledges delivery to the CLI, but the result of an earlier
  // prompt can still be in flight. Track outstanding replies separately.
  const waiting = new Map<string, boolean>();
  const prompt = [
    tools.prompt,
    "Read the applicable AGENTS.md and CLAUDE.md project instructions before working. Formicand tool names have the mcp__formicand__ prefix.",
    ...(await projectInstructions(input.cwd, launch.inheritUserConfig))
  ].join("\n\n");
  const claude = await openClaude(
    stream.iterable,
    input.executablePath,
    {
      ...input.env,
      ...(launch.formicandEntrypoint ? { CLAUDE_CODE_ENTRYPOINT: "formicand" } : {}),
      ...(launch.inheritUserConfig ? {} : { ENABLE_CLAUDEAI_MCP_SERVERS: "false" })
    },
    {
      ...claudePermissions(launch, tools, controls),
      cwd: input.cwd,
      model,
      ...(effort === "off"
        ? { thinking: { type: "disabled" } }
        : effort
          ? { effort: effort === "minimal" ? "low" : effort }
          : {}),
      ...(original ? { resume: original.sessionId } : {}),
      includePartialMessages: true,
      extraArgs: { "replay-user-messages": null },
      systemPrompt: { type: "preset", preset: "claude_code", append: prompt, snapshot: false }
    }
  );
  let sessionId = original?.sessionId;
  const enqueue = (text: string, uuid: ReturnType<typeof randomUUID>) => {
    signal.throwIfAborted();
    if (uuid !== initial) waiting.set(uuid, false);
    stream.push({
      type: "user",
      session_id: sessionId ?? "",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      uuid,
      client_composed: true
    });
  };
  let saved = false;
  const hasSession = () => saved;
  async function remember(frame: SDKMessage) {
    if (!frame.session_id) return;
    if (sessionId && sessionId !== frame.session_id)
      throw new LocalFailure("Claude 返回的会话编号与原会话不一致。" + NEW_WORK);
    sessionId = frame.session_id;
    const version =
      frame.type === "system" && frame.subtype === "init" ? frame.claude_code_version : undefined;
    if (saved && !version) return;
    await saveLocalSession(input.sessionDirectory, {
      program: "claude",
      sessionId,
      model,
      version: version ?? launch.version ?? original?.version ?? ""
    });
    saved = true;
  }

  try {
    const startup = AbortSignal.timeout(45_000);
    const initialized = await untilAborted(
      claude.session.initializationResult(),
      AbortSignal.any([signal, startup])
    ).catch((error: unknown) => {
      if (startup.aborted)
        throw new LocalFailure("Claude 启动超时，请检查程序版本、网络和本机 MCP 配置后重新派活。");
      throw error;
    });
    if (initialized.mcp_servers_applied !== true)
      throw new LocalFailure("Claude 未接收 Formicand 工具，请更新 Claude 后重新检测。");
    enqueue(input.brief, initial);
    await controls.start(enqueue);
    const iterator = claude.session[Symbol.asyncIterator]();
    let response: string | undefined;
    let queued = false;
    let stamped = false;
    let legacyTimeout: AbortSignal | undefined;
    for (;;) {
      const ready: boolean =
        response !== undefined && !background.pending && !queued && !waiting.size && !controls.pending;
      if (ready && !background.needsLegacyTimeout) break;
      // Only an old CLI that cleared its tasks without reporting session state
      // or starting another request can leave a foreground result in limbo.
      // Unrelated progress from a watcher must not renew this deadline.
      if (ready) legacyTimeout ??= AbortSignal.timeout(5_000);
      else legacyTimeout = undefined;
      const receiptTimeout: AbortSignal | undefined =
        response && !background.pending && !queued && waiting.size ? AbortSignal.timeout(60_000) : undefined;
      const timeout: AbortSignal | undefined = legacyTimeout ?? receiptTimeout;
      const item: IteratorResult<SDKMessage, void> | undefined = await untilAborted(
        iterator.next(),
        timeout ? AbortSignal.any([signal, timeout]) : signal
      ).catch((error: unknown) => {
        if (legacyTimeout?.aborted && !signal.aborted) return undefined;
        if (receiptTimeout?.aborted)
          throw new LocalFailure("Claude 未确认途中消息，请更新程序并检查会话后重新派活。");
        throw error;
      });
      if (!item || item.done) break;
      const frame: SDKMessage = item.value;
      if (frame.type === "system") {
        background.observe(frame);
        if (frame.subtype === "init") await remember(frame);
        // A wake-up can spend seconds waiting for the first assistant token.
        if (
          frame.subtype === "init" ||
          (frame.subtype === "status" && frame.status === "requesting") ||
          (frame.subtype === "session_state_changed" && frame.state === "running")
        )
          response = undefined;
      }
      if (frame.type === "rate_limit_event") {
        const info = frame.rate_limit_info;
        // A subscription window can be full while overage still funds this turn.
        if (
          info.status === "rejected" &&
          !info.isUsingOverage &&
          !info.overageInUse &&
          info.overageStatus !== "allowed" &&
          info.overageStatus !== "allowed_warning"
        )
          throw exhausted(usageLimit(info));
      }
      if (frame.type === "system" && frame.subtype === "api_retry" && frame.usage_limit)
        throw exhausted(usageLimit(frame.usage_limit));
      if (frame.type === "assistant" && frame.error) {
        const details = Reflect.get(frame, "api_error_params");
        const info =
          Reflect.get(frame, "rate_limit_info") ??
          (isRecord(details)
            ? (details.rate_limit_info ?? (frame.error === "rate_limit" ? details : undefined))
            : undefined);
        throw claudeError(
          frame.error + " " + contentText(frame.message.content),
          model,
          info ? usageLimit(info) : undefined
        );
      }
      if (frame.type === "result" && (frame.is_error || frame.subtype !== "success")) {
        throw claudeError(
          [
            frame.subtype,
            Reflect.get(frame, "api_error_status"),
            frame.subtype === "success"
              ? frame.result
              : Array.isArray(frame.errors)
                ? frame.errors.join(" ")
                : ""
          ].join(" "),
          model
        );
      }
      const ids = echoedPromptUuids(frame);
      if (ids.length) {
        await controls.accepted(ids);
        if (frame.type === "user") {
          for (const id of ids) if (waiting.has(id)) waiting.set(id, true);
        } else {
          stamped = true;
          for (const id of ids) waiting.delete(id);
        }
      }
      if (frame.type === "assistant" || frame.type === "stream_event") response = undefined;
      history.observe(frame);
      if (frame.type === "result") {
        await remember(frame);
        if (frame.stop_reason === "max_tokens") throw claudeError("max_tokens", model);
        background.observeResult();
        response = history.result(frame);
        queued = (frame.queued_turn_count ?? 0) > 0;
        // Older CLIs only echo the input, without attaching ids to their replies.
        if (!stamped && !queued) for (const [id, replayed] of waiting) if (replayed) waiting.delete(id);
        stamped = false;
        await controls.deliver();
      }
    }
    if (!hasSession() || !response || background.pending || queued || waiting.size || controls.pending)
      throw claude.error(undefined, model);
    return response;
  } catch (error) {
    if (error instanceof LocalFailure || signal.aborted) throw error;
    throw claude.error(error, model);
  } finally {
    history.end();
    stream.end();
    await claude.close();
  }
}
