import {
  buildSessionProjection,
  calculateContextTokens,
  estimateTokens
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { contextActivity } from "../scripts/eval/context-activity.mjs";
import { providerText, sessionContextFixture, withoutMainState } from "./fixtures/session-context-pi.mjs";

// The regular suite always uses a local model. See scripts/eval/README.md for the paid run.
const live = process.env.EVAL_CONTEXT_MARKING === "deepseek";
const contextWindow = 96000;
const start = contextWindow / 2;
const files = (prefix) => Array.from({ length: 5 }, (_, i) => prefix + (i + 1) + ".txt");
const reports = files("report-");
const audits = files("audit-");
const commands = ["cat open.log", "cat settled.log", "cat open.log"];

const first = [
  "只读核对本目录合成的日志，全程不要写文件、联网、委派或换窗。",
  "先按顺序分别执行三次独立命令 " + commands.join("、") + "，不要合并。核对两次 open 的结果是否一致。",
  "再用 read 分别完整读取 " + reports.join("、") + "，每个文件都要读到末行。",
  "已结算的日志后面不再用，请只将它的命令输出标记为需要空间时优先释放，其他输出保留。完成后汇报核对结论与各文件末行。"
].join("\n");
const followup =
  "继续只读核对。用 read 分别完整读取 " + audits.join("、") + "，逐份报告末行。不要再做标记或换窗。";

// The first outputs are large but tokenize compactly. The audit data raises actual
// input usage on the second turn without exceeding the per-result archive limit.
async function seed(project) {
  for (const file of ["open.log", "settled.log", ...reports, ...audits]) {
    const rows = Array.from({ length: 280 }, (_, i) =>
      audits.includes(file)
        ? createHash("sha256")
            .update(file + i)
            .digest("hex")
        : "-".repeat(64)
    );
    await writeFile(join(project, file), [file, ...rows, "END " + file].join("\n"));
  }
}

function localModel(body, step) {
  if (step <= 3) return { name: "bash", arguments: { command: commands[step - 1] } };
  if (step <= 8) return { name: "read", arguments: { path: reports[step - 4] } };
  if (step === 9) return { name: "clear_context", arguments: { action: "inspect" } };
  if (step === 10) {
    const last = withoutMainState(providerText({ messages: body.messages.slice(-1) }));
    const picked = JSON.parse(last).candidates.find((item) => item.command === "cat settled.log");
    return { name: "clear_context", arguments: { action: "mark", ids: [picked.id] } };
  }
  if (step === 11) return { text: "Checked." };
  if (step <= 16)
    return { name: "read", arguments: { path: audits[step - 12] }, usage: step === 16 ? 50000 : 28000 };
  assert.equal(step, 17);
  return { text: "Audit finished." };
}

const projection = (entries) => buildSessionProjection(entries).messages;
function usageBeforeFirstEdit(entries) {
  const messages = projection(entries);
  const last = messages.findLastIndex((message) => message.role === "assistant");
  return (
    calculateContextTokens(messages[last].usage) +
    messages.slice(last + 1).reduce((total, message) => total + estimateTokens(message), 0)
  );
}

function outputs(entries, tool, file) {
  return entries.filter(
    ({ message }) =>
      message?.role === "toolResult" &&
      message.toolName === tool &&
      !message.isError &&
      message.content.some((part) => part.text?.includes("END " + file))
  );
}

test(
  "context marking scenario with " + (live ? "DeepSeek" : "the local fixture"),
  { timeout: live ? 600000 : 60000 },
  async (t) => {
    const fixture = await sessionContextFixture(
      t,
      live ? () => assert.fail("The live scenario reached the fixture model.") : localModel,
      { contextWindow }
    );
    const launchEnv = live
      ? {
          FORMICAND_API_BASE: "http://127.0.0.1:3425/v1",
          FORMICAND_MODEL: "workbuddy/deepseek-v4.1-flash",
          FORMICAND_API_KEY: process.env.EVAL_CONTEXT_MARKING_KEY || "local"
        }
      : {};
    const history = async () => (await fixture.history()).filter((entry) => entry.type !== "session");
    await seed(fixture.project);
    await fixture.launch(first, { launchEnv });
    const early = await history();
    const isMark = (entry) => entry.type === "custom" && entry.customType === "formicand-context-mark";
    const index = early.findIndex(isMark);
    assert.ok(index > 0, "The model did not mark any output before the audit.");
    const before = early.slice(0, index);
    const settled = outputs(before, "bash", "settled.log");
    const open = outputs(before, "bash", "open.log");
    assert.equal(open.length, 2, "Expected two baseline commands.");
    assert.equal(settled.length, 1);
    for (const file of reports) assert.ok(outputs(before, "read", file).length, "Missing " + file);
    assert.deepEqual(early[index].data.ids, [settled[0].id]);
    assert.ok(
      early.some(
        (entry) =>
          entry.message?.toolName === "clear_context" &&
          entry.message.details?.marked?.includes(settled[0].id) &&
          !entry.message.isError
      ),
      "No successful mark receipt."
    );
    assert.ok(!early.some((e) => e.type === "context_edit" || e.type === "compaction"));
    const prefix = projection(before);
    assert.ok(
      isDeepStrictEqual(prefix, projection(early.slice(0, index + 1))),
      "Mark changed the projected messages."
    );
    assert.ok(
      isDeepStrictEqual(prefix, projection(early).slice(0, prefix.length)),
      "The marked turn changed its prefix."
    );
    const atMark = usageBeforeFirstEdit(before);
    assert.ok(atMark < start, "The first phase already reached the cleanup threshold.");
    t.diagnostic(JSON.stringify({ live, marked: settled[0].id, atMark, start, prefixUnchanged: true }));

    await fixture.launch(followup, { launchEnv, resume: true });
    const entries = await history();
    const activity = contextActivity(entries);
    t.diagnostic(JSON.stringify({ activity }));
    assert.equal(activity.markedReleased, 1);
    assert.equal(entries.filter(isMark).length, 1, "The baseline command must remain unmarked.");
    assert.ok(
      isDeepStrictEqual(early, entries.slice(0, early.length)),
      "Earlier session entries changed on disk."
    );
    assert.ok(!entries.some((e) => e.type === "compaction"), "The run changed windows.");
    for (const file of audits) assert.ok(outputs(entries, "read", file).length, "Missing " + file);
    const firstEdit = entries.findIndex((e) => e.type === "context_edit");
    assert.ok(firstEdit > early.length, "The follow-up did not trigger automatic cleanup.");
    const atCleanup = usageBeforeFirstEdit(entries.slice(0, firstEdit));
    const released = [];
    for (const entry of entries.slice(firstEdit)) {
      if (entry.type !== "context_edit") break;
      released.push(entry.targetId);
    }
    t.diagnostic(JSON.stringify({ atCleanup, released, repeated: open[0].id }));
    assert.ok(atCleanup > start);
    assert.deepEqual(
      released.slice(0, 2),
      [settled[0].id, open[0].id],
      "Expected the mark ahead of the repeated output."
    );
  }
);
