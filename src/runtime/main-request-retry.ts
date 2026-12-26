import type { Model, Api, TranscriptContext } from "@earendil-works/pi-ai";
import {
  MainRequestStore,
  MainRequestSnapshotError,
  type MainRequestReplaySkip,
  type MainRequestSnapshot,
  type MainRequestEnvironment
} from "../storage/main-request-store.js";
import { realpath } from "node:fs/promises";
import { normalizeReasoningEffort } from "../kit/model/model-settings.js";
import { needsResponsesForTools } from "../kit/model/openai-tools.js";
import { isMainRuntimeContextText } from "./main-context.js";
import {
  assertMainRequestExecutionScope,
  relocatedMainRequest,
  mainRequestExecutionScope,
  type MainRequestExecutionScope
} from "./main-request-execution-scope.js";
import { currentPiVersion } from "./pi-version.js";

export interface MainRequestExecutionEnvironment extends MainRequestEnvironment {
  executionScope: MainRequestExecutionScope;
}

export class MainRequestConflictError extends Error {
  readonly status = 409;
  readonly code = "main_retry_context_changed";
}

/**
 * An archived wire body is exact only for the Pi release that serialized it, so
 * a different version rebuilds the context instead of replaying.
 */
function replaySkipReason(archived: MainRequestSnapshot, current: string): MainRequestReplaySkip | undefined {
  if (archived.piVersion === current) return undefined;
  return { reason: "pi_version_mismatch", archivedPiVersion: archived.piVersion };
}

/** Only the standard Chat endpoint may move to Responses on the very same OpenAI server. */
function replayEndpoint(archive: MainRequestSnapshot): string {
  if (!needsResponsesForTools(archive.model)) return archive.endpoint;
  if (archive.endpoint !== `${archive.model.baseUrl}/chat/completions`)
    throw new MainRequestConflictError("原请求的模型发送地址已变化，未发送请求。已有内容仍保留。");
  return `${archive.model.baseUrl}/responses`;
}

/** Pi serializes the archived transcript as Responses using the original turn's limits. */
function archivedChatOptions(body: string) {
  const request: Record<string, unknown> = JSON.parse(body);
  const effort = request.reasoning_effort;
  const reasoning = effort === undefined || effort === "none" ? "off" : normalizeReasoningEffort(effort);
  const maxTokens = request.max_completion_tokens ?? request.max_tokens;
  return {
    reasoning: reasoning === "off" ? undefined : reasoning,
    maxTokens: typeof maxTokens === "number" ? maxTokens : undefined
  };
}

export async function mainRequestEnvironment(
  storageRoot: string,
  taskId: string,
  projectDirectory: string
): Promise<MainRequestExecutionEnvironment> {
  return {
    projectDirectory: await realpath(projectDirectory),
    executionScope: await mainRequestExecutionScope({ taskStorageRoot: storageRoot, projectDirectory })
  };
}

/** One failed Main request is replayed until it succeeds; subsequent calls run normally. */
export class MainRequestRetry {
  private loaded = false;
  private archived?: MainRequestSnapshot;
  private replay?: MainRequestSnapshot;
  private replaySkip?: MainRequestReplaySkip;
  private deferredContext = false;
  private slot?: { runId: string; requestId: string };

  constructor(
    readonly store: MainRequestStore,
    readonly runId: string,
    private readonly environment: () => Promise<MainRequestExecutionEnvironment>,
    private readonly requestId?: string,
    private readonly restoreTools?: (names: string[]) => Promise<void>,
    private readonly afterReplay?: (deferredContext: boolean) => Promise<void>,
    private readonly execution?: {
      beginTurn(): void;
      protectReplayScope(scope: MainRequestExecutionScope): void;
    }
  ) {}

  get isReplaying(): boolean {
    return Boolean(this.requestId && (!this.loaded || this.replay));
  }

  /** Archived request this Run retries; absent for a first request. */
  get retryOf(): string | undefined {
    return this.archived ? (this.archived.retryOf ?? this.archived.requestId) : undefined;
  }

  /** Why this retry rebuilt its context instead of replaying the archive. */
  get replaySkipped(): MainRequestReplaySkip | undefined {
    return this.replaySkip;
  }

  async prepare(model: Model<Api>, context: TranscriptContext) {
    const { getCurrentTools, normalizeContext } = await import("@earendil-works/pi-ai/utils/transcript");
    // Tool-less internal requests do not consume a user-turn replay.
    const main = getCurrentTools(context.messages).length > 0;
    if (!main) return { model, context, main };
    this.execution?.beginTurn();
    await this.restore();
    if (this.replay) {
      this.execution?.protectReplayScope(this.replay.executionScope);
      // The current state the runtime adds to the newest message differs on
      // every request; only the conversation itself tells new context apart.
      const input = (messages: TranscriptContext["messages"]) =>
        messages
          .filter(
            (message) =>
              message.role !== "system" &&
              !(message.role === "assistant" && ["error", "aborted"].includes(message.stopReason))
          )
          .map((message) => ({
            role: message.role,
            content: (typeof message.content === "string"
              ? [{ type: "text" as const, text: message.content }]
              : message.content
            ).filter((block) => !(block.type === "text" && isMainRuntimeContextText(block.text))),
            ...(message.role === "toolResult" ? { toolCallId: message.toolCallId } : {})
          }))
          .filter((message) => message.content.length > 0);
      this.deferredContext ||=
        JSON.stringify(input(context.messages)) !== JSON.stringify(input(this.replay.context.messages));
      const archived = normalizeContext(this.replay.context);
      const changeProtocol = replayEndpoint(this.replay) !== this.replay.endpoint;
      return {
        model: this.replay.model,
        context: archived,
        main,
        replay: this.replay,
        replayBody: changeProtocol ? undefined : this.replay.body,
        replayOptions: changeProtocol ? archivedChatOptions(this.replay.body) : undefined
      };
    }
    return { model, context, main };
  }

  async restore(): Promise<void> {
    if (!this.loaded) {
      this.archived = this.requestId
        ? await this.store.inspectPending(async (snapshot) => snapshot && relocatedMainRequest(snapshot))
        : undefined;
      if (this.requestId && this.archived?.requestId !== this.requestId)
        throw new MainRequestSnapshotError("要重试的原请求已变化，已有内容仍保留。请刷新后重试。");
      if (this.archived) this.slot = { runId: this.archived.runId, requestId: this.archived.requestId };
      this.loaded = true;
    }
    if (!this.archived) return;
    // A version mismatch leaves this retry on the ordinary path: Pi rebuilds
    // the context from the live session, and the new snapshot states why the
    // archive was not resent.
    this.replaySkip = replaySkipReason(this.archived, currentPiVersion());
    if (this.replaySkip) return;
    this.replay = this.archived;
    const current = await this.environment();
    if (current.projectDirectory !== this.replay.environment.projectDirectory)
      throw new MainRequestConflictError(
        "原请求的项目目录已变化，已有内容仍保留。请恢复原设置后重试，或发送新消息。"
      );
    try {
      assertMainRequestExecutionScope(this.replay.executionScope, current.executionScope);
    } catch (error) {
      throw new MainRequestConflictError(error instanceof Error ? error.message : String(error));
    }
    const { getCurrentTools } = await import("@earendil-works/pi-ai/utils/transcript");
    await this.restoreTools?.(getCurrentTools(this.replay.context.messages).map((tool) => tool.name));
  }

  async capture(
    input: Omit<
      MainRequestSnapshot,
      | "version"
      | "taskId"
      | "state"
      | "bodySha256"
      | "checksum"
      | "environment"
      | "runId"
      | "executionScope"
      | "piVersion"
      | "replaySkipped"
    >
  ) {
    const { executionScope, ...environment } = await this.environment();
    if (this.replay && JSON.stringify(environment) !== JSON.stringify(this.replay.environment))
      throw new MainRequestConflictError("原请求的执行环境已变化，未发送请求。已有内容仍保留。");
    if (this.replay) {
      try {
        assertMainRequestExecutionScope(this.replay.executionScope, executionScope);
      } catch (error) {
        throw new MainRequestConflictError(error instanceof Error ? error.message : String(error));
      }
      if (input.endpoint !== replayEndpoint(this.replay))
        throw new MainRequestConflictError("原请求的模型发送地址已变化，未发送请求。已有内容仍保留。");
    }
    const retryOf = this.retryOf;
    await this.store.begin(
      {
        ...input,
        ...(retryOf ? { retryOf } : {}),
        piVersion: currentPiVersion(),
        ...(this.replaySkip ? { replaySkipped: this.replaySkip } : {}),
        runId: this.runId,
        environment,
        executionScope
      },
      // An exact replay and a rebuild both claim the archived slot, so neither
      // may overwrite a request that was replaced while this Run started.
      this.replay || this.replaySkip ? this.slot : undefined
    );
    this.slot = { runId: this.runId, requestId: input.requestId };
  }

  async settle(requestId: string, success: boolean): Promise<void> {
    await this.store.settle(requestId, success ? "completed" : "failed");
    if (success && (this.replay || this.replaySkip)) {
      this.replay = undefined;
      this.replaySkip = undefined;
      this.archived = undefined;
      await this.afterReplay?.(this.deferredContext);
    }
  }
}
