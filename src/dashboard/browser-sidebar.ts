import { assertApiSelection } from "../local-agents/selection.js";
import { join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { id } from "../domain/types.js";
import { normalizeReasoningEffort } from "../kit/model/model-settings.js";
import {
  browserPrompt,
  browserSourceSchema,
  capturedPagesSchema,
  pagePartText
} from "../runtime/browser-pages.js";
import { saveBrowserPart } from "../runtime/browser-snapshots.js";
import { resolveModelRole } from "../runtime/role-models.js";
import { mainContextUsagePath, type SessionContextUsage } from "../runtime/session-context-usage.js";
import { conversationModelRequest } from "./main-launch-choice.js";
import { readJsonFile } from "./event-stream.js";
import { liveRuntimeOutput } from "../runtime/runtime-output.js";
import { stripReferencesBlock } from "../runtime/composer-references.js";
import { inputPrompt } from "../workspace/input-store.js";
import { publishTask } from "./catalog-publication.js";
import { HttpError } from "./http.js";
import type { DashboardRoutePorts } from "./routes.js";

const taskId = z.string().regex(/^task_[a-f0-9-]{36}$/);
const profile = z.uuid();
const question = z
  .string()
  .trim()
  .min(1)
  .max(32_000)
  .refine((s) => !s.includes("\0"));
const file = z
  .object({
    name: z
      .string()
      .min(1)
      .max(240)
      .regex(/^[^\\/\0\r\n]+$/),
    data: z.base64().max(2_800_000)
  })
  .strict();
const uploads = z
  .array(file)
  .max(5)
  .refine(
    (files) => files.reduce((total, f) => total + Buffer.byteLength(f.data, "base64"), 0) <= 2 * 1024 * 1024
  );
export const sidebarRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list"), profile }).strict(),
  z
    .object({
      action: z.literal("detail"),
      profile,
      taskId,
      limit: z.int().min(1).max(100).optional(),
      stamp: z.string().max(80).optional(),
      cursor: z
        .object({ runId: z.string().max(128), after: z.int().nonnegative() })
        .strict()
        .optional()
    })
    .strict(),
  z.object({ action: z.literal("pagePart"), profile, taskId, text: pagePartText }).strict(),
  z.object({ action: z.literal("open"), profile, taskId }).strict(),
  z.object({ action: z.literal("stop"), profile, taskId, operationId: z.uuid() }).strict(),
  z
    .object({
      action: z.literal("create"),
      profile,
      operationId: z.uuid(),
      question,
      page: browserSourceSchema
        .pick({ url: true, tabId: true, title: true })
        .extend({
          icon: z
            .string()
            .max(8192)
            .regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+=*$/)
            .optional()
        })
        .strict()
        .optional()
    })
    .strict(),
  z
    .object({
      action: z.literal("send"),
      profile,
      taskId,
      operationId: z.uuid(),
      question,
      pages: capturedPagesSchema,
      files: uploads.optional(),
      model: z.string().min(1).max(300).optional(),
      profileId: z.string().min(1).max(300).optional(),
      thinkingLevel: z.string().max(32).optional()
    })
    .strict()
]);

type SidebarRequest = z.infer<typeof sidebarRequest>;
type Ports = Pick<
  DashboardRoutePorts,
  | "globalTaskPayload"
  | "locateTask"
  | "events"
  | "createTemporaryTask"
  | "taskDetails"
  | "mainCapacity"
  | "launchMainRun"
  | "stopTask"
  | "modelSettings"
  | "normalizeModel"
  | "uploads"
>;

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  timestamp: z.number().optional(),
  content: z.unknown(),
  browserSources: z.array(browserSourceSchema).optional()
});
const transcript = z.object({
  runtime: z.object({ active: z.boolean(), model: z.string().optional() }),
  task: z.object({
    status: z.string(),
    pendingQuestion: z.boolean().optional(),
    title: z.string().optional(),
    goal: z.string().optional()
  }),
  historyPage: z.object({ mode: z.string(), stamp: z.string().optional(), hasMore: z.boolean().optional() }),
  messages: z.array(messageSchema).optional(),
  runtimeEvents: z.array(z.unknown()).optional()
});
const textPart = z.object({ type: z.literal("text"), text: z.string() });
function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part: unknown) => (typeof part === "string" ? part : (textPart.safeParse(part).data?.text ?? "")))
    .join("");
}
const runtimePayload = z.object({
  type: z.string(),
  message: z.object({ role: z.string(), timestamp: z.number().optional() }).optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  isError: z.boolean().optional(),
  assistantMessageEvent: z.object({ type: z.string(), delta: z.string().optional() }).optional()
});
const eventSchema = z.object({ runId: z.string(), eventId: z.string(), payload: runtimePayload });

// Only text and phase names cross the native bridge. Tool arguments, model
// reasoning and results are never part of either snapshots or increments.
function projectUpdate(update: z.infer<typeof runtimePayload>["assistantMessageEvent"]) {
  if (update?.type === "text_delta") return { text: update.delta, phase: "writing" };
  if (update?.type.startsWith("thinking_")) return { phase: "thinking" };
  if (update?.type.startsWith("toolcall_")) return { phase: "preparing" };
  return {};
}
type Action = { name: string; state: "running" | "failed" | "done" | "stopped" };

function summarizeActions(actions: Action[], live: boolean) {
  const groups: (Action & { count: number })[] = [];
  let failed = 0,
    running;
  for (const action of actions) {
    const { name } = action;
    const state = !live && action.state === "running" ? "stopped" : action.state;
    if (state === "failed") failed++;
    if (state === "running") running = name;
    const last = groups.at(-1);
    if (last && last.name === name && last.state === state) last.count++;
    else groups.push({ name, state, count: 1 });
  }
  // Keep the full counts even for unusually long, heterogeneous runs. A
  // bounded detail list and the transcript must fit in one native message.
  return { total: actions.length, failed, running, tools: groups.slice(-200) };
}

function panelActivity(events: unknown[], runId: string | undefined, live: boolean) {
  let text = "",
    phase: string | undefined,
    after = 0;
  const turns = new Map<number, Map<string, Action>>();
  const runs = new Map<string, Map<string, Action>>();
  for (const event of events) {
    const row = eventSchema.safeParse(event).data;
    if (!row || !row.eventId.startsWith("runtime-" + row.runId + "-")) continue;
    const payload = row.payload;
    const boundary = payload.type === "message_end" || payload.type === "message_start";
    if (row.runId === runId) {
      after = Number(row.eventId.split("-").at(-1)) + 1;
      if (boundary || payload.type === "turn_end") {
        text = "";
        phase = undefined;
      }
      const update = projectUpdate(payload.assistantMessageEvent);
      if (update.text) text += update.text;
      if (update.phase) phase = update.phase;
    }
    if (boundary && payload.message?.role === "user") {
      const time = payload.message.timestamp;
      const actions = (time !== undefined && turns.get(time)) || new Map<string, Action>();
      runs.set(row.runId, actions);
      if (time !== undefined) turns.set(time, actions);
    }
    if (payload.toolCallId && payload.type.startsWith("tool_execution_")) {
      const actions = runs.get(row.runId) ?? new Map<string, Action>();
      runs.set(row.runId, actions);
      const name = payload.toolName ?? actions.get(payload.toolCallId)?.name;
      if (name && /^[\w.:-]{1,128}$/.test(name)) {
        const state =
          payload.type === "tool_execution_end" ? (payload.isError ? "failed" : "done") : "running";
        actions.set(payload.toolCallId, { name, state });
      }
    }
  }
  const current = runId ? runs.get(runId) : undefined;
  const actions = current ? [...current.values()] : [];
  return {
    settled(time?: number) {
      const tools = time !== undefined && turns.get(time);
      if (tools && tools.size && (!live || tools !== current))
        return summarizeActions([...tools.values()], false);
    },
    stream: {
      partial: text.slice(0, 60_000),
      phase,
      activity: summarizeActions(actions, true),
      // Older sidebars still consume the flat list.
      tools: actions.slice(-24),
      cursor: runId && after ? { runId, after } : undefined
    }
  };
}

function userContent(text: string) {
  const content = stripReferencesBlock(text);
  const marker = "\n\n<formicand_uploaded_files>\n",
    end = "\n</formicand_uploaded_files>";
  const at = content.lastIndexOf(marker);
  if (at < 0 || !content.endsWith(end)) return { body: content };
  const body = content.slice(0, at);
  try {
    const metadata = z
      .object({ version: z.literal(1), files: z.array(z.object({ name: file.shape.name })) })
      .safeParse(JSON.parse(content.slice(at + marker.length, -end.length)));
    return { body, files: metadata.data?.files.map(({ name }) => name) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { body };
  }
}

// Native messaging has a 1 MiB receive limit. Never pass through tool arguments,
// local attachment paths, model credentials or the raw page manifest.
function panelDetail(raw: unknown, runId?: string) {
  const { runtime, task, historyPage, messages, runtimeEvents } = transcript.parse(raw);
  const activity = panelActivity(runtimeEvents ?? [], runId, runtime.active && !task.pendingQuestion);
  const rows = [];
  let size = 0,
    limited = false;
  for (const row of (messages ?? []).slice().reverse()) {
    const rawText = messageText(row.content);
    const { body, files } = row.role === "user" ? userContent(rawText) : { body: rawText, files: undefined };
    if (!body.trim() && !files?.length) continue;
    if (body.length > 60_000) limited = true;
    const item = {
      role: row.role,
      timestamp: row.timestamp,
      text: body.slice(0, 60_000),
      files,
      sources: row.browserSources,
      activity: row.role === "user" ? activity.settled(row.timestamp) : undefined
    };
    size += Buffer.byteLength(JSON.stringify(item));
    if (size > 650_000) {
      limited = true;
      break;
    }
    rows.push(item);
  }
  return {
    ...runtime,
    title: (task.title || task.goal || "").slice(0, 180),
    status: task.status,
    pendingQuestion: task.pendingQuestion,
    ...(runtime.active ? activity.stream : { partial: "" }),
    stamp: historyPage.stamp,
    unchanged: historyPage.mode === "unchanged",
    more: historyPage.hasMore,
    limited,
    messages: rows.reverse()
  };
}

export async function browserSidebar(ports: Ports, input: SidebarRequest) {
  if (input.action === "list") {
    const { tasks, model } = await ports.globalTaskPayload();
    return {
      model,
      tasks: tasks
        .filter((task) => task.browserSession?.profile === input.profile && !task.archived)
        .slice(0, 100)
        .map(({ taskId, title, goal, updatedAt, status }) => ({
          taskId,
          title: (title || goal || "").slice(0, 180),
          updatedAt,
          status
        }))
    };
  }
  if (input.action === "create") {
    const taskId = id("task");
    const task = await ports.createTemporaryTask(taskId, {
      goal: input.question.slice(0, 4_000),
      browserSession: { profile: input.profile, page: input.page }
    });
    await publishTask(ports.events, task);
    return { taskId };
  }
  const { taskId } = input;
  const location = await ports.locateTask(taskId);
  if (
    location.task.browserSession?.profile !== input.profile ||
    location.task.archived ||
    location.projectRemovedAt
  )
    throw new HttpError(404, "浏览器会话不存在或已归档");
  if (input.action === "pagePart") return saveBrowserPart(join(location.workspaceRoot, taskId), input.text);
  if (input.action === "open") return { taskId };
  if (input.action === "detail") {
    const limit = input.limit ?? 16;
    const runId = location.task.activeRunId;
    if (runId && input.cursor?.runId === runId) {
      const log = join(location.workspaceRoot, taskId, "runs", runId, "runtime-output.log");
      const tail = await liveRuntimeOutput(log)?.followDeltas(input.cursor.after, 800);
      if (tail?.length) {
        let delta = "",
          phase: string | undefined;
        for (const { event } of tail) {
          const update = projectUpdate(runtimePayload.safeParse(event).data?.assistantMessageEvent);
          if (update.text) delta += update.text;
          if (update.phase) phase = update.phase;
        }
        return {
          delta: delta.slice(0, 60_000),
          phase,
          cursor: { runId, after: input.cursor.after + tail.length }
        };
      }
    }
    const detail = panelDetail(
      await ports.taskDetails(taskId, { limit, stamp: input.stamp, previousLimit: limit }),
      runId
    );
    const waiting = detail.active ? undefined : await ports.mainCapacity?.waiting(taskId);
    const selection = location.task.mainSelection;
    return {
      ...detail,
      profileId: selection?.profileId,
      thinkingLevel: selection?.thinkingLevel,
      queuePosition: waiting?.state === "queued" ? (waiting.position ?? 1) : undefined,
      queueFailed: waiting?.state === "failed"
    };
  }
  if (input.action === "stop") {
    const stopped = await ports.stopTask(taskId);
    if (stopped.refused) throw new HttpError(409, "当前没有正在运行的回合");
    return { taskId };
  }
  assertApiSelection(input.profileId);
  const model = input.model === undefined ? undefined : ports.normalizeModel(input.model);
  const thinkingLevel =
    input.thinkingLevel === undefined
      ? undefined
      : normalizeReasoningEffort(input.thinkingLevel, "thinkingLevel");
  let prompt = input.question;
  if (input.pages.length) {
    const { profile } = resolveModelRole(ports.modelSettings.config(), {
      ...conversationModelRequest(location.task),
      ...(model && { model }),
      ...(input.profileId && { profileId: input.profileId })
    });
    const usage = await readJsonFile<SessionContextUsage | null>(
      mainContextUsagePath(location.workspaceRoot, taskId),
      null
    );
    // Conservative UTF-8 allowance for inline text. Leave room for tools,
    // instructions, a response, and the conversation already in the window.
    const available =
      profile.contextWindow - profile.mainMaxTokens - (usage?.tokens ?? 0) - Buffer.byteLength(prompt);
    prompt = await browserPrompt(
      join(location.workspaceRoot, taskId),
      input.pages,
      prompt,
      Math.floor(available / 2)
    );
  }
  const attachmentIds: string[] = [];
  if (input.files?.length) {
    if (!ports.uploads) throw new HttpError(409, "附件服务不可用");
    for (const file of input.files) {
      const received = await ports.uploads.receive(
        file.name,
        Readable.from([Buffer.from(file.data, "base64")])
      );
      attachmentIds.push(received.uploadId);
    }
    const attached = await ports.uploads.attach(location.workspaceRoot, taskId, attachmentIds);
    prompt += inputPrompt(join(location.workspaceRoot, taskId), attached);
  }
  const result = await ports.launchMainRun({
    taskId,
    prompt,
    body: input.question,
    model,
    profileId: input.profileId,
    thinkingLevel,
    ...(attachmentIds.length ? { attachmentIds } : {}),
    source: "composer",
    origin: "http",
    queueWhenFull: true
  });
  return { taskId, status: result.status, queuePosition: result.queuePosition };
}
