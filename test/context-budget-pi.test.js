import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { contextActivity } from "../scripts/eval/context-activity.mjs";
import { providerText, sessionContextFixture, withoutMainState } from "./fixtures/session-context-pi.mjs";

const read = (path, usage) => ({ name: "read", arguments: { path }, usage });

for (const [name, contextWindow, compaction, usage, expected] of [
  ["Pi's default reserve", 32768, { enabled: true }, 14500, 1],
  [
    "a larger reserve for this model",
    64000,
    {
      enabled: true,
      reserveTokens: 0,
      modelOverrides: { "formicand-glm/protocol-fixture": { reserveTokens: 40000 } }
    },
    21000,
    1
  ],
  ["disabled auto-compaction", 32768, { enabled: false, reserveTokens: 25000 }, 14500, 0]
]) {
  test("Pi considers old results before its boundary with " + name, { timeout: 60000 }, async (t) => {
    const fixture = await sessionContextFixture(
      t,
      (_body, step) => {
        if (step === 1) return read("early.txt");
        if (step <= 6) return read("recent.txt", step === 6 ? usage : 1000);
        return { text: "Finished." };
      },
      { contextWindow, compaction }
    );
    await writeFile(join(fixture.project, "early.txt"), "EARLY_" + "x".repeat(14000));
    await writeFile(join(fixture.project, "recent.txt"), "RECENT");
    await fixture.launch("Check the early result and the latest file.");
    const history = await fixture.history();
    const edits = history.filter((e) => e.type === "context_edit");
    assert.equal(edits.length, expected);
    const visible = providerText(fixture.requests.at(-1));
    assert.equal(visible.includes("EARLY_"), !expected);
    assert.match(visible, /RECENT/);
    if (expected) {
      assert.equal(edits[0].targetId, history.find((e) => e.message?.role === "toolResult").id);
      assert.ok(visible.includes("read_history id " + edits[0].targetId));
    }
    assert.equal(fixture.summaries.length, 0);
    assert.equal(fixture.requests.length, 7);
  });
}

for (const cacheRead of [undefined, 44000]) {
  test(
    "Pi chooses a batch with " + (cacheRead ? "a cache hit" : "no cache receipt"),
    { timeout: 60000 },
    async (t) => {
      const fixture = await sessionContextFixture(t, (_body, step) => {
        if (step <= 5) return read("log-" + step);
        if (step < 10) return read("tiny");
        if (step === 10) return { ...read("tiny", 46000), cacheRead };
        return { text: "Done.", usage: 20000, cacheRead: cacheRead && 18000 };
      });
      for (let i = 1; i <= 5; i++)
        await writeFile(join(fixture.project, "log-" + i), "SECRET_" + i + "x".repeat(17000));
      await writeFile(join(fixture.project, "tiny"), "latest");
      await fixture.launch("Check all five log files.");
      const entries = await fixture.history();
      const results = entries.filter((e) => e.message?.role === "toolResult");
      const edits = entries.filter((e) => e.type === "context_edit");
      assert.deepEqual(
        new Set(edits.map((e) => e.targetId)),
        new Set(results.slice(cacheRead ? 1 : 0, cacheRead ? 5 : 4).map((e) => e.id))
      );
      const decisions = entries.filter((e) => e.customType === "formicand-context-budget");
      assert.equal(decisions.length, 1);
      const data = decisions[0].data;
      assert.equal(data.cacheRead, cacheRead ?? null);
      assert.equal(data.results, 4);
      assert.ok(data.estimatedSavings >= data.targetSavings);
      assert.ok(
        Object.values(data).every((v) => v === null || typeof v === "number" || typeof v === "boolean")
      );
      assert.doesNotMatch(providerText(fixture.requests.at(-1)), /formicand-context-budget|estimatedSavings/);
      const { batches } = contextActivity(entries);
      assert.equal(batches.length, 1);
      assert.equal(batches[0].nextMiss, cacheRead ? 2000 : null);
      assert.equal(batches[0].estimatedSuffix, data.estimatedSuffix);
      assert.equal(fixture.summaries.length, 0);
      assert.equal(fixture.requests.length, 11);
    }
  );
}

const toolText = (message) => withoutMainState(providerText({ messages: [message] }));
const archivePath = (value) => /Full output saved to: (tool-results\/\S+\.json)/.exec(value)?.[1];

for (const role of ["executor", "reviewer"]) {
  test("the " + role + " shares admission and can read its own original", { timeout: 60000 }, async (t) => {
    const original = "ROLE_EVIDENCE_" + "x".repeat(8000);
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return read(join(fixture.project, "evidence.txt"), 56000);
      const last = toolText(body.messages.findLast((m) => m.role === "tool"));
      if (step === 2) {
        const id = archivePath(last);
        assert.ok(id);
        return { name: "read_history", arguments: { id } };
      }
      if (step === 3) {
        assert.equal(last, "Characters 0–" + original.length + " of " + original.length + ".\n" + original);
        if (role === "reviewer")
          return { name: "submit_review", arguments: { verdict: "pass", findings: [] } };
      }
      return { text: "Done." };
    });
    await writeFile(join(fixture.project, "evidence.txt"), original);
    await fixture.launch("Check the original.", {
      launchEnv: {
        FORMICAND_AGENT_ROLE: role,
        FORMICAND_AGENT_ID: "fixture-" + role,
        FORMICAND_SUBAGENT_CALL_ID: "fixture-call",
        FORMICAND_SUBAGENT_TOKEN: "fixture-token",
        FORMICAND_SUBAGENT_RESULT: join(fixture.root, "result.json")
      }
    });
    assert.equal(fixture.requests.length, role === "reviewer" ? 4 : 3);
    assert.equal(fixture.summaries.length, 0);
  });
}

test(
  "sustained input growth advances pressure without changing Pi's reserve",
  { timeout: 60000 },
  async (t) => {
    const sequence = [60000, 66000, 72000, 78000, 84000, 90000, 100000];
    const fixture = await sessionContextFixture(
      t,
      (_body, step) => {
        if (step <= sequence.length) return read(step <= 2 ? "log-" + step : "tiny", sequence[step - 1]);
        return { text: "Done." };
      },
      { contextWindow: 128000, compaction: { enabled: true } }
    );
    for (const i of [1, 2]) await writeFile(join(fixture.project, "log-" + i), "x".repeat(14000));
    await writeFile(join(fixture.project, "tiny"), "short");
    await fixture.launch("Compare two log files.");
    const entries = await fixture.history();
    const decisions = entries.filter((e) => e.customType === "formicand-context-budget");
    assert.equal(decisions.length, 1);
    const { data } = decisions[0];
    assert.equal(data.bufferTokens, 12000);
    assert.equal(data.pressureAt, 99616);
    assert.ok(data.pressure && data.usedTokens < data.effectiveTokens - 8192);
    assert.equal(data.results, 2);
    assert.ok(data.estimatedSavings >= data.minimumSavings && data.estimatedSavings < data.targetSavings);
    assert.equal(fixture.requests.length, sequence.length + 1);
    assert.equal(fixture.summaries.length, 0);
  }
);

test(
  "a tight step archives the reads that no longer fit, the next step starts fresh and archive reads advance",
  { timeout: 60000 },
  async (t) => {
    const files = Array.from({ length: 4 }, (_, i) => "FILE_" + i + "x".repeat(16000));
    let archived,
      id,
      recovered = "",
      pages = 0;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return { parallelCalls: files.map((_, i) => read("file-" + i)), usage: 42000 };
      const tools = body.messages.filter((m) => m.role === "tool").map(toolText);
      if (step === 2) {
        assert.equal(tools.length, 4);
        assert.equal(tools.filter(archivePath).length, 1);
        archived = tools.findIndex(archivePath);
        id = archivePath(tools[archived]);
        assert.ok(tools.reduce((sum, text) => sum + Math.ceil(Buffer.byteLength(text) / 4), 0) <= 15000);
        return read("file-" + archived);
      }
      if (step === 3) assert.equal(tools.at(-1), files[archived]);
      if (step > 3) {
        const next = /^Characters (\d+)–(\d+) of (\d+)\.\n([\s\S]+)$/.exec(tools.at(-1));
        assert.ok(next, "a read must yield a page, not another pointer");
        assert.equal(Number(next[1]), recovered.length);
        assert.ok(Number(next[2]) > recovered.length);
        assert.equal(Number(next[3]), files[archived].length);
        assert.ok(Buffer.byteLength(next[0]) <= 1250 * 4);
        recovered += next[4];
        assert.equal(Number(next[2]), recovered.length);
        pages++;
        if (recovered.length === files[archived].length) return { text: "Restored." };
      }
      assert.ok(step < 10);
      return { name: "read_history", arguments: { id, start: recovered.length }, usage: 56000 };
    });
    for (const [i, file] of files.entries()) await writeFile(join(fixture.project, "file-" + i), file);
    await fixture.launch("Check the files together, then verify the archived one.");
    assert.ok(pages > 1);
    assert.equal(recovered, files[archived]);
    assert.equal((await readdir(join(fixture.sessions, "tool-results"))).length, 1);
    const original = JSON.parse(await readFile(join(fixture.sessions, id), "utf8"));
    assert.equal(original.content[0].text, recovered);
    const history = await fixture.history();
    assert.ok(
      history
        .filter((e) => e.message?.toolName === "read_history")
        .every((e) => !e.message.details.archivedOutput)
    );
    assert.equal(fixture.summaries.length, 0);
    assert.equal(fixture.requests.length, 3 + pages);
  }
);

test(
  "a model override tightens admission before handoff and missing usage cannot replay stale pressure",
  { timeout: 60000 },
  async (t) => {
    const content = "完整🙂证据".repeat(640);
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step === 1) return read("evidence", 1000);
        const last = toolText(body.messages.findLast((m) => m.role === "tool"));
        if (step === 2) {
          assert.equal(last, content);
          return read("evidence", 20000);
        }
        if (step === 3) {
          assert.ok(archivePath(last));
          return { name: "clear_context", arguments: { action: "window" }, usage: 20000 };
        }
        if (step === 4) return read("evidence", null);
        assert.equal(last, content);
        return { text: "Done." };
      },
      {
        compaction: {
          enabled: true,
          reserveTokens: 0,
          modelOverrides: { "formicand-glm/protocol-fixture": { reserveTokens: 40000 } }
        }
      }
    );
    await writeFile(join(fixture.project, "evidence"), content);
    await fixture.launch("Review evidence across windows.");
    assert.equal(fixture.summaries.length, 1);
    assert.equal(fixture.requests.length, 5);
    const entries = await fixture.history();
    const window = entries.findLastIndex((e) => e.type === "compaction");
    assert.equal(entries[window].details.reason, "manual");
    assert.ok(!entries.slice(window + 1).some((entry) => entry.customType === "formicand-context-capacity"));
  }
);

test(
  "Pi protects a recovered source beyond the five latest parallel results, then releases it",
  { timeout: 60000 },
  async (t) => {
    const original = "EVIDENCE_TO_RESTORE" + "x".repeat(16000);
    let id;
    const fixture = await sessionContextFixture(t, (body, step) => {
      const visible = body.messages.filter((m) => m.role === "tool").map(toolText);
      if (step === 1) return read("source");
      if (step === 2)
        return { name: "search_history", arguments: { query: "EVIDENCE_TO_RESTORE", tool: "read" } };
      if (step === 3) {
        id = JSON.parse(visible.at(-1))[0].id;
        return { name: "read_history", arguments: { id } };
      }
      if (step === 4) return { parallelCalls: Array.from({ length: 5 }, () => read("small")), usage: 53000 };
      if (step <= 6) {
        assert.equal(visible[0], original);
        assert.match(visible[2], /EVIDENCE_TO_RESTORE/);
        return read("small", 53000);
      }
      assert.equal(step, 7);
      assert.ok(visible[0].includes("read_history id " + id));
      return { text: "Done." };
    });
    await writeFile(join(fixture.project, "source"), original);
    await writeFile(join(fixture.project, "small"), "OK");
    await fixture.launch("Review old evidence while checking newer receipts.");
    assert.equal(fixture.requests.length, 7);
    assert.equal(fixture.summaries.length, 0);
  }
);

test(
  "files read together all stay until the model has had three steps with them",
  { timeout: 60000 },
  async (t) => {
    const files = Array.from({ length: 14 }, (_, i) => "PART_" + i + "_" + "x".repeat(8000));
    const present = [];
    const fixture = await sessionContextFixture(t, (body, step) => {
      const visible = providerText(body);
      present.push(files.filter((_, i) => visible.includes("PART_" + i + "_")).length);
      if (step === 1) return { parallelCalls: files.map((_, i) => read("part-" + i)) };
      if (step <= 4) return read("small-" + step, 40000);
      return { text: "Done." };
    });
    for (const [i, file] of files.entries()) await writeFile(join(fixture.project, "part-" + i), file);
    for (const i of [2, 3, 4]) await writeFile(join(fixture.project, "small-" + i), "OK " + i);
    await fixture.launch("Compare every part.");
    assert.deepEqual(present, [0, 14, 14, 14, 5]);
    assert.equal(fixture.summaries.length, 0);
  }
);

for (const [used, count, chars] of [
  [265000, 13, 19700],
  [307000, 15, 9200]
]) {
  test(
    `${count} parallel reads from ${used} tokens reach the model once even past the pressure line`,
    { timeout: 60000 },
    async (t) => {
      const present = [];
      const fixture = await sessionContextFixture(
        t,
        (body, step) => {
          const visible = providerText(body);
          present.push(
            Array.from({ length: count }, (_, i) => "KEY_" + i + "_").filter((key) => visible.includes(key))
              .length
          );
          if (step === 1)
            return { parallelCalls: Array.from({ length: count }, (_, i) => read("part-" + i)), usage: used };
          if (step === 2) return read("small", 345000);
          return { text: "Done." };
        },
        { contextWindow: 400000, compaction: { enabled: true, reserveTokens: 16384 } }
      );
      // The key sits in the middle, where an archive preview would not show it.
      const half = "x".repeat(chars / 2);
      for (let i = 0; i < count; i++)
        await writeFile(join(fixture.project, "part-" + i), half + "KEY_" + i + "_" + half);
      await writeFile(join(fixture.project, "small"), "OK");
      await fixture.launch("Compare every part.");
      assert.equal(present[1], count);
      // Once seen, they are what pressure may take.
      assert.ok(present[2] < count);
      assert.equal(fixture.summaries.length, 0);
    }
  );
}

// Images are not charged to a step's text budget, so they can push one request past the window.
for (const [name, chars, images] of [
  ["an old result that closes the gap spares every new image", 10000, 15],
  ["with no old result to clear, one new image closes the gap", 100, 14]
]) {
  test(name, { timeout: 60000 }, async (t) => {
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step === 1) return read("old");
        if (step === 2)
          return {
            parallelCalls: Array.from({ length: 15 }, (_, i) => read(`image-${i}.png`)),
            usage: 30000
          };
        return { text: "Done." };
      },
      { compaction: { enabled: true, reserveTokens: 16384 } }
    );
    const pixel = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    await writeFile(join(fixture.project, "old"), "a".repeat(chars));
    for (let i = 0; i < 15; i++) await writeFile(join(fixture.project, `image-${i}.png`), pixel);
    await fixture.launch("Compare every image.", { launchEnv: { FORMICAND_SUPPORTS_IMAGES: "1" } });
    const parts = fixture.requests[2].messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : []
    );
    assert.equal(parts.filter((part) => part.type === "image_url").length, images);
    assert.equal(fixture.summaries.length, 0);
  });
}

test(
  "with too little to edit, a small window warns before Pi alone requests the summary",
  { timeout: 60000 },
  async (t) => {
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        const visible = providerText(body);
        if (step === 1) return read("small", 14000);
        if (step === 2) {
          const remaining = Number(/About (\d+) before automatic handoff/.exec(visible)?.[1]);
          assert.ok(remaining > 2300 && remaining < 2400);
          assert.match(visible, /session_notes/);
          return read("small", 16500);
        }
        assert.match(visible, /FIXTURE_SUMMARY/);
        assert.match(visible, /RETAIN_THIS/);
        return { text: "Done." };
      },
      { contextWindow: 32768, compaction: { enabled: true, keepRecentTokens: 1 } }
    );
    await writeFile(join(fixture.project, "small"), "Recent evidence");
    await fixture.launch("RETAIN_THIS through the window change.");
    const entries = await fixture.history();
    assert.deepEqual(
      entries.filter((e) => e.type === "compaction").map((e) => e.details.reason),
      ["threshold"]
    );
    assert.equal(entries.filter((e) => e.customType === "formicand-context-capacity").length, 1);
    assert.ok(!entries.some((e) => e.type === "context_edit"));
    assert.equal(fixture.summaries.length, 1);
    assert.equal(fixture.requests.length, 3);
  }
);
