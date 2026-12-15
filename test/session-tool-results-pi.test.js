import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { providerText, sessionContextFixture, withoutMainState } from "./fixtures/session-context-pi.mjs";

test(
  "an agent can fold completed reads, reject stale IDs and fetch originals without changing windows",
  { timeout: 60000 },
  async (t) => {
    const tool = (action, rest = {}) => ({ name: "clear_context", arguments: { action, ...rest } });
    let id, otherId;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step <= 7) return read("chunk-" + (step - 1) + ".txt");
      if (step === 8) return tool("inspect");
      const last = withoutMainState(providerText({ messages: body.messages.slice(-1) }));
      if (step === 9) {
        const { candidates, remaining } = JSON.parse(last);
        assert.ok(remaining > 0);
        assert.deepEqual(
          candidates.map((item) => item.file),
          ["chunk-0.txt", "chunk-1.txt"]
        );
        assert.doesNotMatch(last, /CHUNK_0_MARKER|CHUNK_1_MARKER/);
        id = candidates[0].id;
        otherId = candidates[1].id;
        return tool("fold", { ids: [id, "unknown"], summary: "Do not keep this suggestion." });
      }
      if (step === 10) {
        assert.match(last, /eligible/);
        assert.match(providerText(body), /CHUNK_0_MARKER/);
        return tool("fold", { ids: [id], summary: "First read was the baseline." });
      }
      if (step === 11) {
        const text = providerText(body);
        assert.match(text, /First read was the baseline/);
        assert.doesNotMatch(text, /CHUNK_0_MARKER/);
        assert.match(text, /CHUNK_6_MARKER/);
        assert.match(text, new RegExp("read_history id " + id));
        return { name: "read_history", arguments: { id } };
      }
      if (step === 12) {
        assert.match(last, /CHUNK_0_MARKER/);
        return { name: "session_notes", arguments: { action: "focus", topic: "new", text: "Other topic" } };
      }
      if (step === 13) return tool("fold", { ids: [otherId], summary: "Cannot fold an earlier topic." });
      assert.match(last, /eligible/);
      assert.match(providerText(body), /CHUNK_1_MARKER/);
      return { text: "Retrieved the original and protected other work." };
    });
    const { chunks } = evidence();
    for (const [index, chunk] of chunks.entries())
      await writeFile(join(fixture.project, "chunk-" + index + ".txt"), chunk);
    await fixture.launch("Read the files and fold the completed part only.");
    const history = await fixture.history();
    assert.equal(
      history.some((entry) => entry.type === "compaction"),
      false
    );
    assert.deepEqual(
      history.filter((entry) => entry.type === "context_edit").map((e) => e.targetId),
      [id]
    );
    assert.equal(history.find((entry) => entry.id === id).message.toolName, "read");
  }
);

const evidence = () => ({
  big: "RESULT_HEAD\n" + "middle ".repeat(1450) + "ORIGINAL_ONLY" + " middle".repeat(1450) + "\nRESULT_TAIL",
  // About 4.5K tokens each: four of them clear the 16K a 64K window asks for.
  chunks: Array.from({ length: 9 }, (_, index) => `CHUNK_${index}_MARKER\n` + `sample-${index} `.repeat(2000))
});
const read = (path, usage) => ({ name: "read", arguments: { path }, usage });

test(
  "real Pi archives large tool results and clears older results in one worthwhile batch",
  { timeout: 60_000 },
  async (t) => {
    const { big, chunks } = evidence();
    let cleared = [];
    const fixture = await sessionContextFixture(t, (body, step) => {
      assert.ok(body.tools.length);
      const visible = body.messages.filter((message) => message.role === "tool");
      if (step === 1) return read("big.txt");
      if (step === 2) {
        const preview = providerText({ messages: visible });
        for (const marker of ["RESULT_HEAD", "RESULT_TAIL", "tool-results/"])
          assert.ok(preview.includes(marker));
        assert.ok(!preview.includes("ORIGINAL_ONLY"));
      }
      if (step < 11) {
        // Past half the window, but the four results old enough to clear hold
        // less than half of that: they are left for a batch that repays the cache.
        if (step === 10) assert.match(providerText({ messages: visible }), /CHUNK_0_MARKER/);
        return read(`chunk-${step - 2}.txt`, step >= 9 ? 36000 : 1000);
      }
      // Without the state Main's runtime adds to the newest result.
      const text = withoutMainState(providerText({ messages: visible }));
      // The call stays visible; the placeholder adds only the entry read_history restores it from.
      cleared = [...text.matchAll(/\[Old tool result content cleared; read_history id ([0-9a-f]+)\]/g)].map(
        (match) => match[1]
      );
      for (const index of [0, 1, 2, 3]) assert.ok(!text.includes(`CHUNK_${index}_MARKER`));
      for (const index of [4, 5, 6, 7, 8]) assert.ok(text.includes(`CHUNK_${index}_MARKER`));
      assert.ok(body.messages.some((message) => message.tool_calls?.some((call) => call.id === "call_2")));
      return { text: "Results retained in the transcript." };
    });
    await writeFile(join(fixture.project, "big.txt"), big);
    for (const [index, chunk] of chunks.entries())
      await writeFile(join(fixture.project, `chunk-${index}.txt`), chunk);
    await fixture.launch("Inspect all the evidence files in order.");
    const entries = await fixture.history();
    const results = entries.filter((entry) => entry.message?.role === "toolResult");
    const edits = entries.filter((entry) => entry.type === "context_edit");
    assert.deepEqual(
      edits.map((entry) => entry.targetId),
      results.slice(0, 5).map((entry) => entry.id)
    );
    assert.deepEqual(
      cleared,
      results.slice(0, 5).map((entry) => entry.id)
    );
    assert.match(results[1].message.content[0].text, /CHUNK_0_MARKER/);
    const [path] = results[0].message.content[0].text.match(/tool-results\/\S+\.json/);
    const original = JSON.parse(await readFile(join(fixture.sessions, path), "utf8"));
    assert.equal(original.content[0].text, big);
  }
);

test(
  "an imminent threshold can be avoided by clearing a smaller recoverable batch",
  { timeout: 60_000 },
  async (t) => {
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step === 1) return read("early.txt");
        if (step <= 6) return read("small.txt", step === 6 ? 57000 : 1000);
        assert.doesNotMatch(providerText(body), /CHUNK_0_MARKER/);
        assert.match(providerText(body), /read_history id/);
        assert.match(providerText(body), /RECENT_MARKER/);
        return { text: "Continued in the same window." };
      },
      { compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1 } }
    );
    await writeFile(join(fixture.project, "early.txt"), evidence().chunks[0]);
    await writeFile(join(fixture.project, "small.txt"), "RECENT_MARKER");
    await fixture.launch("Read the evidence and check current progress.");
    const entries = await fixture.history();
    assert.equal(entries.filter((e) => e.type === "context_edit").length, 1);
    assert.equal(fixture.summaries.length, 0);
    assert.equal(
      entries.some((e) => e.type === "compaction"),
      false
    );
  }
);

test("an explicit legacy override still disables automatic clearing", { timeout: 60_000 }, async (t) => {
  const { big, chunks } = evidence();
  const fixture = await sessionContextFixture(
    t,
    (body, step) => {
      if (step === 1) return read("big.txt");
      if (step < 12) return read(`chunk-${step - 2}.txt`, step >= 9 ? 36000 : 1000);
      assert.match(
        providerText({ messages: body.messages.filter((m) => m.role === "tool") }),
        /CHUNK_0_MARKER/
      );
      return { text: "Everything is still here." };
    },
    { config: { contextTrim: false } }
  );
  await writeFile(join(fixture.project, "big.txt"), big);
  for (const [index, chunk] of chunks.entries())
    await writeFile(join(fixture.project, `chunk-${index}.txt`), chunk);
  await fixture.launch("Inspect all the evidence files in order.");
  assert.equal((await fixture.history()).filter((entry) => entry.type === "context_edit").length, 0);
});

test(
  "a 1M-token window starts clearing at 100K tokens, not at half the window",
  { timeout: 60_000 },
  async (t) => {
    // Each stays under the archive size, about 4.7K tokens: eleven clear the 50K that 100K asks for.
    const pad = (index) => String(index).padStart(2, "0");
    const chunks = Array.from(
      { length: 17 },
      (_, index) => `WIDE_${pad(index)}_MARKER\n` + `x${pad(index)} `.repeat(4700)
    );
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step <= 17) return read(`wide-${step - 1}.txt`, step === 17 ? 130000 : 1000);
        const text = providerText({ messages: body.messages.filter((message) => message.role === "tool") });
        assert.ok(!text.includes("WIDE_00_MARKER"), "the oldest result is cleared");
        for (const index of [12, 13, 14, 15, 16]) assert.ok(text.includes(`WIDE_${pad(index)}_MARKER`));
        return { text: "Cleared the oldest." };
      },
      { contextWindow: 1_000_000 }
    );
    for (const [index, chunk] of chunks.entries())
      await writeFile(join(fixture.project, `wide-${index}.txt`), chunk);
    await fixture.launch("Inspect all the wide files in order.");
    const edits = (await fixture.history()).filter((entry) => entry.type === "context_edit").length;
    assert.ok(edits >= 10 && edits <= 12, `one batch of about 50K tokens, not ${edits} results`);
  }
);

test(
  "clearing takes what is shown again or can be fetched again first, and a placeholder's entry restores the rest",
  { timeout: 60_000 },
  async (t) => {
    const { chunks } = evidence();
    const bash = (command, usage) => ({ name: "bash", arguments: { command }, usage });
    const steps = [
      bash("cat chunk-0.txt"),
      read("chunk-1.txt"),
      bash("cat chunk-2.txt"),
      read("chunk-3.txt"),
      bash("cat chunk-4.txt"),
      // The same command again: the result before it is shown again.
      bash("cat chunk-4.txt"),
      read("chunk-5.txt"),
      read("chunk-6.txt"),
      read("chunk-7.txt"),
      read("chunk-8.txt", 36000)
    ];
    let restoreFrom;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step <= steps.length) return steps[step - 1];
      const visible = body.messages.filter((message) => message.role === "tool");
      const text = withoutMainState(providerText({ messages: visible }));
      if (step === steps.length + 1) {
        // A command's output, gone once cleared, outlasts the newer file reads.
        assert.ok(text.includes("CHUNK_2_MARKER"));
        for (const index of [0, 1, 3]) assert.ok(!text.includes(`CHUNK_${index}_MARKER`), `chunk ${index}`);
        assert.equal(text.split("CHUNK_4_MARKER").length - 1, 1, "only the newer copy of the same command");
        const placeholders = [
          ...text.matchAll(/\[Old tool result content cleared; read_history id ([0-9a-f]+)\]/g)
        ];
        assert.equal(placeholders.length, 4);
        // The oldest command output, first in the conversation, cannot be had by running anything again.
        restoreFrom = placeholders[0][1];
        return { name: "read_history", arguments: { id: restoreFrom } };
      }
      assert.match(providerText({ messages: visible.slice(-1) }), /CHUNK_0_MARKER/);
      return { text: "Restored the command output." };
    });
    for (const [index, chunk] of chunks.entries())
      await writeFile(join(fixture.project, `chunk-${index}.txt`), chunk);
    await fixture.launch("Inspect the evidence files.");
    const entries = await fixture.history();
    const results = entries.filter((entry) => entry.message?.role === "toolResult");
    assert.deepEqual(
      new Set(entries.filter((entry) => entry.type === "context_edit").map((entry) => entry.targetId)),
      new Set([4, 1, 3, 0].map((index) => results[index].id))
    );
    assert.equal(restoreFrom, results[0].id);
  }
);
