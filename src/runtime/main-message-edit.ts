import { writeHandoffSummary, type SummaryCompletion } from "../kit/session/handoff-summary.js";
import {
  beginMessageEditTransaction,
  recordMessageEditBranch,
  rollbackMessageEditTransaction
} from "./main-message-edit-transaction.js";
import { stripReferencesBlock } from "./composer-references.js";
import { createHash, randomUUID } from "node:crypto";
import { realPlace } from "../kit/real-place.js";
import { mkdir, readFile, readdir, rename, stat, writeFile, realpath } from "node:fs/promises";
import { join, dirname, resolve, basename } from "node:path";
import type { SessionManager, SessionEntry } from "@earendil-works/pi-coding-agent";
import { conversationMessages, type ConversationMessage } from "./conversation-view.js";
import { scanEditableBranch } from "./editable-session.js";
import { readTaskRuntimeEvents } from "./conversation-history.js";
import { historyFileIdentity } from "./conversation-page.js";
import { mainContextPaths, persistMainSessionContext } from "./main-context.js";
import { mainContextUsagePath, type SessionContextUsage } from "./session-context-usage.js";
import { recentContextTail } from "../kit/session/context-handoff.js";
import { SUMMARY_INSTRUCTIONS, sessionHandoff, type HandoffScope } from "./session-handoff.js";
import { readMainInput, mainInputPath, type MainInput } from "./main-continuation.js";
import { readTaskInput, type InputFile } from "../workspace/input-store.js";
import { LocalWorkspaceStore } from "../workspace/workspace-store.js";
import { mainRequestEnvironment } from "./main-request-retry.js";
import {
  MainRequestSnapshotError,
  MainRequestStore,
  mainRequestPath
} from "../storage/main-request-store.js";
import { readQueuedUserTurn } from "./queued-user-turn.js";
import { HumanRequestStore } from "./human.js";
import { atomicWrite } from "../storage/atomic-file.js";
import { whenMissing } from "../platform/missing-file.js";

export class MainMessageEditConflict extends Error {
  readonly status = 409;
  readonly code = "main_message_edit_conflict";
}
export interface EditTextFile {
  name: string;
  text: string;
  size: number;
}
export interface MessageEditTarget {
  messageId: string;
  scopeToken: string;
  versionId: string;
  runId: string;
  body: string;
  attachments: Array<InputFile | EditTextFile>;
}
export interface MessageEditRequest {
  messageId: string;
  scopeToken: string;
  versionId: string;
  runId: string;
  editId: string;
}
interface ArchivedVersion {
  versionId: string;
  messageId: string;
  sessionFile: string;
  replacedBy: string;
  retrySnapshotPath?: string;
  messages?: ConversationMessage[];
  runtimeEvents?: Record<string, unknown>[];
  historyFile?: string;
  currentMessageId?: string;
  groupId?: string;
  preview?: string;
  createdAt?: string;
  activityCount?: number;
}
interface Versions {
  version: 1;
  taskId: string;
  versionId: string;
  sessionFile: string;
  excludedRuns: string[];
  prefixEvents: Record<string, unknown>[];
  archives: ArchivedVersion[];
  edits: Array<{ editId: string; runId: string; prompt: string; target: MessageEditRequest }>;
}
/** One record file per accepted message; the id never names another path. */
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export async function saveAcceptedMainMessage(root: string, taskId: string, input: MainInput) {
  if (input.source === "human" || !input.messageId) return;
  const directory = join(root, taskId, "sessions", "main", "user-inputs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, `${input.messageId}.json`),
    JSON.stringify({ ...input, taskId, accepted: true }),
    { mode: 0o600, flag: "wx" }
  );
}
async function readDurableMainMessage(
  root: string,
  taskId: string,
  file: string
): Promise<MainInput & { accepted: boolean }> {
  const value = JSON.parse(
    await readFile(join(root, taskId, "sessions", "main", "user-inputs", file), "utf8")
  );
  if (
    !value ||
    typeof value !== "object" ||
    value.version !== 1 ||
    value.taskId !== taskId ||
    typeof value.messageId !== "string" ||
    `${value.messageId}.json` !== file ||
    typeof value.prompt !== "string" ||
    !Number.isFinite(value.submittedAt) ||
    !["composer", "inbox"].includes(value.source) ||
    typeof value.accepted !== "boolean"
  )
    throw new Error("主动用户输入记录无法恢复，历史已保留。");
  return value as MainInput & { accepted: boolean };
}
/**
 * What one accepted message itself chose, while it is still accepted.
 *
 * The Run's input file names only the newest accepted message, so a later
 * message replaces the explicit thinking level an earlier one picked before
 * that earlier message opens its turn. This record is written once per
 * accepted message and is the one that speaks for it.
 */
export async function readAcceptedMainMessage(
  root: string,
  taskId: string,
  messageId: string
): Promise<MainInput | undefined> {
  if (!MESSAGE_ID.test(messageId) || messageId.includes("..")) return undefined;
  const value = await readDurableMainMessage(root, taskId, `${messageId}.json`).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  return value?.accepted ? value : undefined;
}
async function durableMainMessages(
  root: string,
  taskId: string
): Promise<Array<MainInput & { accepted: boolean }>> {
  const directory = join(root, taskId, "sessions", "main", "user-inputs");
  const files = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    files
      .filter((file) => /^[a-zA-Z0-9._-]+\.json$/.test(file))
      .map((file) => readDurableMainMessage(root, taskId, file))
  );
}
const versionsPath = (root: string, taskId: string) =>
  join(root, taskId, "sessions", "main", "versions.json");
export async function readMessageVersions(root: string, taskId: string): Promise<Versions | undefined> {
  try {
    const value = JSON.parse(await readFile(versionsPath(root, taskId), "utf8")) as Versions | null;
    const sessionDirectory = join(resolve(root), taskId, "sessions", "main", "pi");
    if (
      !value ||
      typeof value.sessionFile !== "string" ||
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- versions.json 从磁盘读出，旧版本文件的 version 不是 1 时必须拒绝恢复
      value.version !== 1 ||
      value.taskId !== taskId ||
      dirname(resolve(value.sessionFile)) !== sessionDirectory ||
      !Array.isArray(value.archives) ||
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 归档从磁盘 JSON 读出，旧版本可能内联历史而没有独立文件
      !value.archives.every((archive) => typeof archive?.historyFile === "string") ||
      !Array.isArray(value.edits) ||
      !Array.isArray(value.excludedRuns) ||
      !Array.isArray(value.prefixEvents)
    )
      throw new Error("会话版本记录无法恢复，已保留历史。");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
async function atomicJson(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}
/** An explicit version must follow a deliberate project-folder change too. */
export async function alignMessageVersionSession(
  root: string,
  taskId: string,
  projectDirectory: string,
  versions: Versions
): Promise<Versions> {
  const target = await realpath(resolve(projectDirectory));
  const directory = join(root, taskId, "sessions/main/pi");
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const session = SessionManager.open(versions.sessionFile, directory);
  if ((await realPlace(resolve(session.getCwd()))) === target) return versions;
  const fork = SessionManager.forkFrom(versions.sessionFile, target, directory);
  const sessionFile = fork.getSessionFile()!;
  // The SDK defers an empty branch until an assistant response; flush before spawn.
  const temporary = `${sessionFile}.${randomUUID()}.tmp`;
  await writeFile(
    temporary,
    [fork.getHeader(), ...fork.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    { mode: 0o600 }
  );
  await rename(temporary, sessionFile);
  const next = { ...versions, sessionFile };
  await atomicJson(versionsPath(root, taskId), next);
  return next;
}
export function messageVersionSummaries(versions?: Versions) {
  return (
    versions?.archives.map((archive) => ({
      versionId: archive.versionId,
      messageId: archive.messageId,
      currentMessageId: archive.currentMessageId,
      groupId: archive.groupId,
      replacedBy: archive.replacedBy,
      preview: archive.preview,
      createdAt: archive.createdAt,
      activityCount: archive.activityCount ?? 0
    })) ?? []
  );
}
export async function readArchivedMessageVersion(root: string, taskId: string, versionId: string) {
  const archive = (await readMessageVersions(root, taskId))?.archives.find(
    (value) => value.versionId === versionId
  );
  if (!archive) return;
  if (!archive.historyFile) throw new MainMessageEditConflict("历史版本缺少归档文件，记录已保留。");
  if (basename(archive.historyFile) !== archive.historyFile || archive.historyFile !== `${versionId}.json`)
    throw new MainMessageEditConflict("历史版本路径无效，记录已保留。");
  const value = JSON.parse(
    await readFile(join(root, taskId, "sessions/main/message-versions", archive.historyFile), "utf8")
  );
  if (!value || !Array.isArray(value.messages) || !Array.isArray(value.runtimeEvents))
    throw new MainMessageEditConflict("历史版本无法读取，记录已保留。");
  return { messages: value.messages, runtimeEvents: value.runtimeEvents };
}
async function externalizeArchives(root: string, taskId: string, archives: ArchivedVersion[]) {
  const directory = join(root, taskId, "sessions/main/message-versions");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return Promise.all(
    archives.map(async ({ messages, runtimeEvents, ...archive }) => {
      if (archive.historyFile) return archive;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(archive.versionId))
        throw new MainMessageEditConflict("历史版本标识无效，记录已保留。");
      const historyFile = `${archive.versionId}.json`;
      await atomicJson(join(directory, historyFile), {
        messages: messages ?? [],
        runtimeEvents: runtimeEvents ?? []
      });
      return { ...archive, historyFile, activityCount: archive.activityCount ?? runtimeEvents?.length ?? 0 };
    })
  );
}
export function versionRuntimeEvents(events: Record<string, unknown>[], versions?: Versions) {
  return versions
    ? [
        ...versions.prefixEvents,
        ...events.filter((event) => !versions.excludedRuns.includes(String(event.runId)))
      ]
    : events;
}
function userText(entry: SessionEntry): string | undefined {
  if (entry.type === "custom_message" && entry.customType === "formicand-user-message") {
    const details = entry.details as { message?: string } | undefined;
    return details?.message;
  }
  if (entry.type !== "message" || entry.message.role !== "user") return;
  const content = entry.message.content;
  return (
    readQueuedUserTurn(content)?.text ??
    (typeof content === "string"
      ? content
      : content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""))
  );
}
/**
 * The user's opening messages (including early steering) and the reply to them.
 */
export async function firstMainExchange(
  root: string,
  taskId: string
): Promise<{ user: string; assistant: string } | undefined> {
  const { session } = await currentMainSession(root, taskId);
  if (!session) return undefined;
  const user: string[] = [];
  let assistant = "";
  for (const entry of session.getBranch()) {
    const text = userText(entry);
    if (text !== undefined) {
      if (assistant) break;
      const body = stripReferencesBlock(text).trim();
      if (body) user.push(body);
      continue;
    }
    if (!user.length || entry.type !== "message" || entry.message.role !== "assistant") continue;
    const reply = entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    if (reply.trim()) assistant = reply.trim();
  }
  return assistant ? { user: user.join("\n\n"), assistant } : undefined;
}
/** What Main last said to the user's latest message, or undefined while it has said nothing yet. */
export async function latestMainReply(
  root: string,
  taskId: string,
  /** Read as if the conversation ended with this message. */
  until?: string
): Promise<string | undefined> {
  for (const entry of await savedBranch(root, taskId, until)) {
    if (userText(entry) !== undefined) return undefined;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const { content } = entry.message;
    const reply = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    if (reply.trim()) return reply.trim();
  }
  return undefined;
}

/** The last reply that ended a turn: a copy that goes up to it breaks off nothing. */
export async function lastEndingReply(root: string, taskId: string): Promise<string | undefined> {
  return (await savedBranch(root, taskId)).find(
    (entry) =>
      entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop"
  )?.id;
}

/** The conversation as it is saved, from its last entry back. */
async function savedBranch(root: string, taskId: string, until?: string): Promise<SessionEntry[]> {
  const { file } = await currentMainSessionFile(root, taskId);
  // Main may be adding to the file right now, and opening it as a session can
  // write to it. A line still being written does not parse and is left out.
  const saved = file && (await readFile(file, "utf8").catch(whenMissing("")));
  if (!saved) return [];
  const { parseSessionEntries } = await import("@earendil-works/pi-coding-agent");
  const entries = parseSessionEntries(saved).filter((entry) => entry.type !== "session");
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  let entry = until === undefined ? entries.at(-1) : byId.get(until);
  while (entry) {
    branch.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }
  return branch;
}

/** The edited branch, or the most recent Pi file when the task has no explicit version. */
async function currentMainSessionFile(root: string, taskId: string) {
  const versions = await readMessageVersions(root, taskId);
  const directory = join(root, taskId, "sessions", "main", "pi");
  const files = versions
    ? []
    : await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
  const recent = await Promise.all(
    files
      .filter((file) => file.isFile() && file.name.endsWith(".jsonl"))
      .map(async (file) => ({
        path: join(directory, file.name),
        modified: (await stat(join(directory, file.name))).mtimeMs
      }))
  );
  const file = versions?.sessionFile ?? recent.sort((a, b) => b.modified - a.modified)[0]?.path;
  return { versions, directory, file };
}
export async function currentMainSession(root: string, taskId: string) {
  const { versions, directory, file } = await currentMainSessionFile(root, taskId);
  if (!file) return { versions, session: undefined };
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  return { versions, session: SessionManager.open(file, directory) };
}

/** The Dashboard may write the session while no Main process owns it. */
export async function compactStoredMainSession(
  session: SessionManager,
  scope: HandoffScope,
  contextWindow: number | undefined,
  /** Main's model, which writes the summary; without one the handoff is the records alone. */
  summarize?: { complete: SummaryCompletion; contextWindow: number }
): Promise<boolean> {
  const entries = session.getBranch();
  const file = session.getSessionFile();
  const projection = session.buildSessionProjection();
  if (
    !file ||
    !projection.messages.some((message) => message.role === "user" || message.role === "assistant")
  )
    return false;
  const { serializeConversation, convertToLlm, estimateTokens } =
    await import("@earendil-works/pi-coding-agent");
  const summary =
    summarize &&
    (await writeHandoffSummary(
      serializeConversation(convertToLlm(projection.messages)),
      summarize.contextWindow,
      summarize.complete,
      SUMMARY_INSTRUCTIONS
    ));
  const draft = await sessionHandoff({
    session,
    entries,
    scope,
    contextWindow,
    summary: summary || undefined,
    reason: "manual",
    firstKeptEntryId: recentContextTail(projection, estimateTokens, contextWindow)
  });
  const tokens = (messages: typeof projection.messages) =>
    messages.reduce((total, message) => total + estimateTokens(message), 0);
  session.appendCompaction(
    draft.summary,
    draft.firstKeptEntryId,
    tokens(projection.messages),
    draft.details,
    true
  );
  const state = await persistMainSessionContext(
    mainContextPaths(scope.workspaceRoot, scope.taskId),
    session.getBranch()
  );
  if (contextWindow) {
    const snapshot: SessionContextUsage = {
      contextWindow,
      tokens: tokens(session.buildSessionProjection().messages),
      sessionFile: basename(file),
      window: 1 + state.contextEpoch
    };
    await atomicWrite(mainContextUsagePath(scope.workspaceRoot, scope.taskId), JSON.stringify(snapshot), {
      mode: 0o600
    });
  }
  return true;
}
/** Editable identities are accepted composer inputs or persisted Inbox submissions, never arbitrary Pi user messages. */
async function editableSource(root: string, taskId: string, runId: string | undefined) {
  if (!runId) return;
  const { versions, directory, file } = await currentMainSessionFile(root, taskId);
  if (!file) return;
  const allEvents = await readTaskRuntimeEvents(root, taskId, undefined, true);
  const events = versionRuntimeEvents(allEvents, versions);
  const runIds = [...new Set(events.map((event) => String(event.runId)))];
  if (!runIds.includes(runId)) runIds.push(runId);
  const inputs = (
    await Promise.all(
      runIds.map(async (id) => ({ runId: id, input: await readMainInput(mainInputPath(root, taskId, id)) }))
    )
  ).filter((record) => record.input && record.input.source !== "human");
  const durableRecords = await durableMainMessages(root, taskId);
  const durableInputs = durableRecords.filter((input) => input.accepted);
  // Durable decisions supersede every legacy fallback, including explicitly rejected launches.
  const durableIds = new Set(durableRecords.map((input) => input.messageId));
  const rejectedIds = new Set(
    durableRecords.filter((input) => !input.accepted).map((input) => input.messageId)
  );
  const cancelled = new Set(
    events
      .filter((event) => event.type === "user.message_cancelled")
      .map((event) => (event.payload as { messageId?: string }).messageId)
  );
  const accepted = [
    ...durableInputs.map((input) => ({
      time: input.submittedAt,
      text: readQueuedUserTurn(input.prompt)?.text ?? input.prompt,
      body: input.body,
      runId: input.runId,
      messageId: input.messageId
    })),
    ...inputs
      .filter((record) => !durableIds.has(record.input!.messageId))
      .map((record) => ({
        time: record.input!.submittedAt,
        text: readQueuedUserTurn(record.input!.prompt)?.text ?? record.input!.prompt,
        body: record.input!.body,
        runId: record.runId,
        messageId: record.input!.messageId
      })),
    ...events
      .filter(
        (event) =>
          event.type === "user.interjected" &&
          !rejectedIds.has((event.payload as { messageId?: string }).messageId) &&
          !cancelled.has((event.payload as { messageId?: string }).messageId)
      )
      .map((event) => {
        const payload = event.payload as { message: string; messageId: string; createdAt: string };
        return {
          time: Date.parse(payload.createdAt || String(event.occurredAt)),
          text: payload.message,
          body: undefined,
          runId: String(event.runId),
          messageId: payload.messageId
        };
      })
  ].sort((a, b) => b.time - a.time);
  const latest = accepted[0];
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- accepted 由输入事件与快照拼出，任务还没有任何用户输入时数组为空
  if (!latest) return;
  return { latest, runId, file, directory, versions, events, allEvents };
}

type EditableSource = NonNullable<Awaited<ReturnType<typeof editableSource>>>;

function findEditableEntry(session: SessionManager, latest: EditableSource["latest"]) {
  return session.getBranch().find((entry) => matchesEditableEntry(entry, latest));
}

function matchesEditableEntry(entry: SessionEntry, latest: EditableSource["latest"]) {
  if (userText(entry) !== latest.text || Date.parse(entry.timestamp) < latest.time - 1000) return false;
  const identity =
    entry.type === "message" && entry.message.role === "user"
      ? readQueuedUserTurn(entry.message.content)?.messageId
      : entry.type === "custom_message"
        ? (entry.details as { _formicandInbox?: { messageId?: string } } | undefined)?._formicandInbox
            ?.messageId
        : undefined;
  return latest.messageId ? identity === latest.messageId : true;
}

async function editableTarget(
  root: string,
  taskId: string,
  { latest, versions, runId }: EditableSource,
  entryId: string,
  sessionId: string
): Promise<MessageEditTarget> {
  let body = latest.body ?? latest.text;
  const attachments: Array<InputFile | EditTextFile> = [];
  let inlineSource = latest.text;
  const marker = "\n\n<formicand_uploaded_files>\n";
  const boundary = latest.text.lastIndexOf(marker);
  if (boundary >= 0 && latest.text.endsWith("\n</formicand_uploaded_files>")) {
    const manifest = JSON.parse(
      latest.text.slice(boundary + marker.length, -"\n</formicand_uploaded_files>".length)
    );
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files) || manifest.files.length > 10)
      throw new Error("原消息附件引用无效。");
    for (const file of manifest.files) {
      if (!file || typeof file.uploadId !== "string") throw new Error("原消息附件引用无效。");
      attachments.push((await readTaskInput(join(root, taskId), file.uploadId)).file);
    }
    body = latest.body ?? latest.text.slice(0, boundary);
    inlineSource = latest.text.slice(0, boundary);
  }
  const inlineMarker = "\n\nAttached files:\n";
  const inlineBoundary = inlineSource.indexOf(inlineMarker);
  if (inlineBoundary >= 0) {
    const sections = inlineSource
      .slice(inlineBoundary + inlineMarker.length)
      .split(/\n\n(?=--- [^\n]+ ---\n)/);
    const files = sections.map((section) => /^--- ([^\n]+) ---\n([\s\S]*)$/.exec(section));
    if (
      files.length <= 3 &&
      files.every(
        (file) => file && !/[\\/\0]/.test(file[1]) && Buffer.byteLength(file[2], "utf8") <= 128 * 1024
      )
    ) {
      attachments.unshift(
        ...files.map((file) => ({
          name: file![1],
          text: file![2],
          size: Buffer.byteLength(file![2], "utf8")
        }))
      );
      body = latest.body ?? inlineSource.slice(0, inlineBoundary);
    }
  }
  // The `/` and `@` manifest is rebuilt from the edited words, not edited itself.
  if (latest.body === undefined) body = stripReferencesBlock(body);
  const task = await new LocalWorkspaceStore(root).readTask(taskId);
  const scopeToken = createHash("sha256")
    .update(JSON.stringify(await mainRequestEnvironment(root, taskId, task.projectDirectory ?? root)))
    .digest("hex");
  return {
    scopeToken,
    messageId: latest.messageId ?? entryId,
    versionId: versions?.versionId ?? sessionId,
    runId,
    body,
    attachments
  };
}

/** Edits always reopen the authoritative branch under the task lock. */
export async function latestEditableMessage(root: string, taskId: string, runId?: string) {
  const source = await editableSource(root, taskId, runId);
  if (!source) return;
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const session = SessionManager.open(source.file, source.directory);
  const entry = findEditableEntry(session, source.latest);
  if (!entry) return;
  const target = await editableTarget(root, taskId, source, entry.id, session.getSessionId());
  return {
    original: source.latest.text,
    target,
    entry,
    session,
    versions: source.versions,
    events: source.events,
    allEvents: source.allEvents
  };
}

interface EditableBranchMatch {
  stamp: string;
  entryId?: string;
  sessionId: string;
}
// A detail poll only needs the matched IDs. Retaining the SDK session would pin the entire transcript.
const editableMatches = new Map<string, EditableBranchMatch>();

export async function latestEditableTarget(root: string, taskId: string, runId?: string) {
  const source = await editableSource(root, taskId, runId);
  if (!source) return;
  const { file, latest } = source;
  const revision = await historyFileIdentity(file);
  if (!revision) return;
  const stamp = createHash("sha256")
    .update(JSON.stringify([revision, latest.messageId, latest.time]))
    .update(latest.text)
    .digest("hex");
  let match = editableMatches.get(file);
  if (match?.stamp !== stamp) {
    const found = await scanEditableBranch(file, (entry) => matchesEditableEntry(entry, latest));
    if (!found) return;
    match = { stamp, ...found };
    editableMatches.delete(file);
    editableMatches.set(file, match);
    if (editableMatches.size > 64) editableMatches.delete(editableMatches.keys().next().value!);
  }
  if (match.entryId) return editableTarget(root, taskId, source, match.entryId, match.sessionId);
}
/** Caller holds the Task's idle/project lock. A branch copies only the prefix, retaining the old immutable session. */
export async function prepareMessageEdit(
  root: string,
  taskId: string,
  request: MessageEditRequest,
  prompt: string,
  runId: string,
  replacementMessageId?: string
) {
  const existing = await readMessageVersions(root, taskId);
  const repeated = existing?.edits.find((edit) => edit.editId === request.editId);
  if (repeated) {
    if (repeated.prompt !== prompt || JSON.stringify(repeated.target) !== JSON.stringify(request))
      throw new MainMessageEditConflict("该重发标识已用于其他输入，请刷新后重试。");
    return { repeatedRunId: repeated.runId, rollback: undefined, goalForTask: undefined };
  }
  const source = await latestEditableMessage(root, taskId, request.runId);
  if (
    !source ||
    source.target.messageId !== request.messageId ||
    source.target.versionId !== request.versionId ||
    source.target.scopeToken !== request.scopeToken
  )
    throw new MainMessageEditConflict("可编辑的消息或会话版本已变化，编辑内容仍保留，请刷新后重试。");
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { session, entry, versions, events, allEvents } = source;
  const retryPath = mainRequestPath(root, taskId);
  const retrySnapshot = await new MainRequestStore(retryPath, taskId)
    .read()
    .then((snapshot) => (snapshot ? JSON.stringify(snapshot) : undefined))
    .catch(async (error: unknown) => {
      if (!(error instanceof MainRequestSnapshotError)) throw error;
      return readFile(retryPath, "utf8").catch((readError: NodeJS.ErrnoException) => {
        if (readError.code === "ENOENT") return undefined;
        throw readError;
      });
    });
  const sourceFile = session.getSessionFile()!;
  const archivedMessages = conversationMessages(session.getBranch());
  const human = new HumanRequestStore(root);
  const retiredHumanRequests = (await human.list(taskId))
    .filter(
      (question) =>
        question.runId === request.runId &&
        // The replacement branches to a new Run. Old Inbox requests cannot
        // deliver to that branch, even when they precede the edited follow-up.
        (question.delivery === "inbox" || Date.parse(question.createdAt) >= Date.parse(entry.timestamp)) &&
        question.status === "pending"
    )
    .map((question) => question.requestId);
  await beginMessageEditTransaction(
    root,
    taskId,
    runId,
    {
      version: 1,
      taskId,
      versionId: source.target.versionId,
      sessionFile: sourceFile,
      excludedRuns: [],
      prefixEvents: [],
      archives: [],
      edits: []
    },
    { editId: request.editId, prompt },
    retiredHumanRequests
  );
  try {
    for (const requestId of retiredHumanRequests) await human.supersede(taskId, requestId, runId);
    let sessionFile: string;
    if (entry.parentId) {
      sessionFile = session.createBranchedSession(entry.parentId)!;
      // Model/settings entries can precede the first user message. That prefix
      // has no assistant, so the SDK also defers this branched file.
      const temporary = `${sessionFile}.${randomUUID()}.tmp`;
      await writeFile(
        temporary,
        [session.getHeader(), ...session.getEntries()].map((value) => JSON.stringify(value)).join("\n") +
          "\n",
        { mode: 0o600, flag: "wx" }
      );
      await rename(temporary, sessionFile);
    } else {
      const fresh = SessionManager.create(session.getCwd(), session.getSessionDir());
      fresh.appendCustomEntry("formicand-message-edit", { sourceFile, messageId: entry.id });
      sessionFile = fresh.getSessionFile()!;
      // Pi persists an empty session lazily; ensure its header and audit entry exist before spawn.
      await writeFile(
        sessionFile,
        [fresh.getHeader(), ...fresh.getEntries()].map((value) => JSON.stringify(value)).join("\n") + "\n",
        { mode: 0o600 }
      );
    }
    await recordMessageEditBranch(root, taskId, sessionFile);
    const branch = SessionManager.open(sessionFile).getBranch();
    const cutoff = events.findIndex((record) => {
      const event = record.type === "runtime_event" ? (record.payload as Record<string, unknown>) : record;
      const message = event.message as
        | {
            id?: string;
            role?: string;
            content?: unknown;
            timestamp?: number;
            details?: { _formicandInbox?: { messageId?: string } };
          }
        | undefined;
      const identity =
        message?.id ??
        (message?.role === "user"
          ? readQueuedUserTurn(message.content)?.messageId
          : message?.details?._formicandInbox?.messageId);
      return (
        event.type === "message_start" &&
        (identity === source.target.messageId ||
          (!identity &&
            message?.timestamp === Date.parse(entry.timestamp) &&
            userText({ type: "message", message: event.message } as SessionEntry) === userText(entry)))
      );
    });
    const prefixEvents = cutoff >= 0 ? events.slice(0, cutoff) : [];
    const versionId = randomUUID();
    const retrySnapshotPath =
      retrySnapshot === undefined
        ? undefined
        : join(root, taskId, "sessions", "main", `request-before-edit-${versionId}.json`);
    if (retrySnapshotPath) await writeFile(retrySnapshotPath, retrySnapshot!, { mode: 0o600, flag: "wx" });
    const groupId =
      versions?.archives.find((value) => value.currentMessageId === source.target.messageId)?.groupId ??
      source.target.messageId;
    const currentMessageId = replacementMessageId ?? source.target.messageId;
    const messageIndex = archivedMessages.findIndex(
      (message) => message.id === source.target.messageId || message.id === entry.id
    );
    const next: Versions = {
      version: 1,
      taskId,
      versionId,
      sessionFile,
      excludedRuns: [...new Set(allEvents.map((event) => String(event.runId)))],
      prefixEvents,
      archives: await externalizeArchives(root, taskId, [
        ...(versions?.archives ?? []).map((value) =>
          value.groupId === groupId ? { ...value, currentMessageId } : value
        ),
        {
          versionId: source.target.versionId,
          messageId: entry.id,
          sessionFile: sourceFile,
          replacedBy: versionId,
          retrySnapshotPath,
          messages: archivedMessages.slice(Math.max(0, messageIndex)),
          runtimeEvents: cutoff >= 0 ? events.slice(cutoff) : events,
          currentMessageId,
          groupId,
          preview: source.target.body.slice(0, 160),
          createdAt: new Date().toISOString(),
          activityCount: (cutoff >= 0 ? events.slice(cutoff) : events).length
        }
      ]),
      edits: [...(versions?.edits ?? []), { editId: request.editId, runId, prompt, target: request }]
    };
    const path = versionsPath(root, taskId);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
    await rename(temporary, path);
    const firstUser = branch.find((entry) => userText(entry) !== undefined);
    const goalForTask = firstUser ? undefined : stripReferencesBlock(prompt).slice(0, 4000);
    const prepared = {
      sessionFile,
      goalForTask,
      async rollback() {
        await rollbackMessageEditTransaction(root, taskId);
      }
    };
    try {
      await persistMainSessionContext(
        mainContextPaths(root, taskId),
        branch,
        goalForTask ? { runtimeGoal: goalForTask } : {}
      );
    } catch (error) {
      await prepared.rollback();
      throw error;
    }
    return prepared;
  } catch (error) {
    await rollbackMessageEditTransaction(root, taskId);
    throw error;
  }
}
