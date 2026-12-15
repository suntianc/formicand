import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionHandoff } from "../dist/src/runtime/session-handoff.js";
import { DIRECTORY_MARKER, TOPIC_MARKER } from "../dist/src/runtime/session-work.js";
import { sessionNotesPath, writeSessionNotes } from "../dist/src/runtime/session-notes.js";

const taskId = "hand-off";
const user = (id, content) => ({ type: "message", id, message: { role: "user", content } });
const select = (current) => ({ type: "custom", customType: DIRECTORY_MARKER, data: { taskId, current } });
const topic = (id, title) => ({
  type: "custom",
  customType: TOPIC_MARKER,
  data: { taskId, topic: { id, title } }
});
async function page(entries, options = {}) {
  const result = await sessionHandoff({
    session: { getSessionFile: () => undefined },
    scope: { taskId, workspaceRoot: tmpdir() },
    entries,
    contextWindow: 64000,
    reason: "overflow",
    firstKeptEntryId: null,
    ...options
  });
  return result.summary;
}

test("outside-work entries and current user messages have distinct labels", async () => {
  const text = await page([user("before", "No push"), user("now", "Edit README"), select({ draftId: "a" })]);
  assert.match(text, /## Session messages outside work\nEntry before\nNo push/);
  assert.match(text, /## User messages\nUser #1\nEdit README/);
  assert.equal(text.match(/User #1\n/g)?.length, 1);
});

test("handoff keeps whole recent unscoped messages and one reference per other work", async () => {
  const text = await page([
    user("first-id", "OLD-SESSION-MESSAGE"),
    user("middle-id", "OLDER-SESSION-MESSAGE"),
    user("last-id", "TOO-LARGE".repeat(2000)),
    user("recent", "Do not push."),
    user("next", "Do not modify config.json."),
    user("prior-topic", "Only in the research topic"),
    topic("topic:one", "Research"),
    user("alpha-1", "Alpha private request"),
    select({ draftId: "a", title: "Alpha" }),
    user("alpha-2", "Alpha private correction"),
    user("beta-1", "Beta private request"),
    select({ draftId: "b", title: "Beta" }),
    user("alpha-3", "Return to the first draft"),
    select({ draftId: "a", title: "Alpha" }),
    user("now", "Active request"),
    select({ draftId: "c", title: "Gamma" })
  ]);
  assert.ok(text.length <= 6000);
  assert.match(text, /3 .*first-id.*last-id/);
  assert.match(text, /Do not push\./);
  assert.match(text, /Do not modify config\.json\./);
  assert.match(text, /Active request/);
  assert.doesNotMatch(text, /SESSION-MESSAGE|middle-id|TOO-LARGE|private|Only in|Return to|alpha-[12]/);
  assert.match(text, /Research.*1 .*prior-topic/);
  assert.match(text, /Alpha.*3 .*alpha-3/);
  assert.match(text, /Beta.*1 .*beta-1/);
  assert.ok(text.indexOf("Alpha") < text.indexOf("Beta"));
  assert.equal(text.split("Alpha").length - 1, 1);
});

test("handoff uses spare space for session messages and work references, keeping each reference whole", async () => {
  const fits = "Follow the project rules. ".repeat(48);
  const entries = [user("only-id", "SESSION-LONG".repeat(1000)), user("rules", fits)];
  for (let i = 0; i < 40; i++) {
    entries.push(user("ref-" + i, "PRIVATE-" + i), select({ draftId: String(i), title: "Draft " + i }));
  }
  entries.push(user("latest", "Continue the current draft"), select({ draftId: "active" }));
  const text = await page(entries);
  assert.ok(text.length <= 6000);
  assert.match(text, /1 omitted .*only-id.*only-id/);
  assert.ok(text.includes(fits));
  assert.match(text, /Draft 39.*1 .*ref-39/);
  assert.match(text, /Continue the current draft/);
  assert.doesNotMatch(text, /SESSION-LONG|PRIVATE-/);
  const rows = (body) => body.split("\n").filter((line) => line.includes('"Draft '));
  assert.equal(rows(text).length, 40);
  const compact = await page(entries, { contextWindow: 8000 });
  assert.ok(compact.length <= 2000);
  assert.match(compact, /Draft 39.*1 .*ref-39/);
  assert.match(compact, /Continue the current draft/);
  for (const line of rows(compact)) assert.match(line, /"Draft (\d+)".*ref-\1$/);
});

test("legacy notes stay on the handoff alongside separate draft and development notes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "old-pi-notes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = { getSessionFile: () => join(root, "branch.jsonl"), getSessionId: () => "old-id" };
  // Use the previous version's storage convention, independent of the current path builder.
  const key = createHash("sha256").update(session.getSessionId()).digest("hex");
  await mkdir(join(root, "session-notes"));
  await writeFile(join(root, "session-notes", key + ".md"), "Legacy session note");
  const draft = { directory: join(root, "original") };
  const dev = { directory: join(root, "development"), developmentId: "dev" };
  for (const [site, workId] of [
    [draft, "draft:original"],
    [dev, "development:dev"]
  ]) {
    const entries = [user("start", "Do the work"), select(site)];
    assert.match(await page(entries, { session }), /Legacy session note/);
    await writeSessionNotes(sessionNotesPath(session, workId), "append", "Work note " + workId);
    const text = await page(entries, { session });
    assert.match(text, /Legacy session note/);
    assert.ok(text.includes("Work note " + workId));
    if (site === dev) assert.doesNotMatch(text, /Work note draft/);
  }
  assert.equal((await page([], { session })).split("Legacy session note").length - 1, 1);
});
