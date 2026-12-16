import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { providerText, sessionContextFixture, withoutMainState } from "./fixtures/session-context-pi.mjs";

const contextTool = (action, rest = {}, usage) => ({
  name: "clear_context",
  arguments: { action, ...rest },
  usage
});
const lastResult = (body) => withoutMainState(providerText({ messages: body.messages.slice(-1) }));
const markedEntries = (history) =>
  history.filter((entry) => entry.type === "custom" && entry.customType === "formicand-context-mark");
const editedIds = (history) =>
  history.filter((entry) => entry.type === "context_edit").map((entry) => entry.targetId);

test(
  "marks survive work changes and restart, precede duplicate results and leave the cached prefix alone",
  { timeout: 60000 },
  async (t) => {
    let marked, prefix;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1 || step === 4) return read("chunk-0.txt");
      if (step === 2 || step === 3)
        return { name: "bash", arguments: { command: "cat chunk-" + (step - 1) + ".txt" } };
      if (step <= 9) return read("chunk-" + (step - 2) + ".txt");
      if (step === 10)
        return { name: "session_notes", arguments: { action: "focus", topic: "new", text: "Other topic" } };
      if (step === 11 || step === 16) return contextTool("inspect");
      const last = lastResult(body);
      if (step === 12) {
        const { candidates, context, cleanup } = JSON.parse(last);
        assert.ok(context.remaining > 0);
        assert.equal(context.capacity, 64000);
        assert.equal(context.used + context.remaining, context.capacity);
        assert.ok(cleanup.duplicateTokens > 4000);
        assert.equal(cleanup.markedTokens, 0);
        assert.ok(!candidates.some((item) => item.call === "call_1"));
        assert.doesNotMatch(last, /CHUNK_\d_MARKER/);
        marked = candidates.find((item) => item.call === "call_3");
        assert.equal(marked?.command, "cat chunk-2.txt");
        assert.equal(candidates[0].command, "cat chunk-1.txt");
        return contextTool("mark", { ids: [marked.id, "unknown"] });
      }
      if (step === 13) {
        assert.match(last, /eligible/);
        return contextTool("inspect");
      }
      if (step === 14) {
        assert.ok(JSON.parse(last).candidates.some((item) => item.id === marked.id));
        prefix = body.messages.slice(0, -1);
        return contextTool("mark", { ids: [marked.id] });
      }
      if (step === 15) {
        assert.equal(
          last.trim(),
          "Marked 1 result (~" +
            marked.tokens +
            " tokens) for priority cleanup. Context remains unchanged until automatic cleanup runs."
        );
        assert.deepEqual(body.messages.slice(0, prefix.length), prefix);
        assert.doesNotMatch(providerText(body), /formicand-context-mark|Old tool result content cleared/);
        return { text: "Continue after restart." };
      }
      if (step === 17) {
        const { candidates, cleanup } = JSON.parse(last);
        assert.equal(cleanup.markedTokens, marked.tokens);
        assert.ok(!candidates.some((item) => item.id === marked.id));
        assert.match(providerText(body), /CHUNK_2_MARKER/);
        return read("chunk-8.txt", 36000);
      }
      if (step === 18) {
        assert.doesNotMatch(providerText(body), /CHUNK_2_MARKER/);
        assert.match(providerText(body), /CHUNK_1_MARKER/);
        return { name: "read_history", arguments: { id: marked.id } };
      }
      assert.equal(step, 19);
      assert.match(last, /CHUNK_2_MARKER/);
      return { text: "Retrieved the original." };
    });
    for (const [index, chunk] of evidence().chunks.entries())
      await writeFile(join(fixture.project, "chunk-" + index + ".txt"), chunk);
    await fixture.launch("Mark one completed command from the previous topic.");
    const before = await fixture.history();
    assert.deepEqual(
      markedEntries(before).map((entry) => entry.data),
      [{ ids: [marked.id] }]
    );
    assert.deepEqual(editedIds(before), []);
    await fixture.launch("Continue working.", { resume: true });
    const history = await fixture.history();
    const results = before.filter((entry) => entry.message?.role === "toolResult");
    assert.equal(markedEntries(history).length, 1);
    assert.deepEqual(editedIds(history), [marked.id, results[0].id, results[3].id, results[4].id]);
    assert.equal(
      history.some((entry) => entry.type === "compaction"),
      false
    );
    assert.deepEqual(history.slice(0, before.length), before);
  }
);

test("repeated reads do not crowd the command out of the preview", { timeout: 60000 }, async (t) => {
  let ids, tokens;
  const fixture = await sessionContextFixture(t, (body, step) => {
    if (step === 1) return { name: "bash", arguments: { command: "cat sample.txt" } };
    if (step <= 17) return read("sample.txt");
    if (step === 18) return contextTool("inspect");
    if (step === 19) {
      const { candidates, cleanup } = JSON.parse(lastResult(body));
      assert.equal(candidates.length, 1);
      assert.equal(cleanup.shown, 1);
      assert.equal(cleanup.candidateCount, 1);
      assert.equal(candidates[0].command, "cat sample.txt");
      ids = [candidates[0].id];
      tokens = candidates[0].tokens;
      return contextTool("mark", { ids });
    }
    assert.equal(step, 20);
    assert.equal(
      lastResult(body).trim(),
      "Marked 1 result (~" +
        tokens +
        " tokens) for priority cleanup. Context remains unchanged until automatic cleanup runs."
    );
    return { text: "Marked both." };
  });
  await writeFile(join(fixture.project, "sample.txt"), "line\n".repeat(200));
  await fixture.launch("Mark only the command behind the repeated reads.");
  const history = await fixture.history();
  assert.deepEqual(
    markedEntries(history).map((entry) => entry.data),
    [{ ids }]
  );
  assert.deepEqual(editedIds(history), []);
});

test(
  "inspect ranks distinct evidence, respects checkout changes and accepts the displayed batch",
  { timeout: 60000 },
  async (t) => {
    let ids;
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return read("tiny.txt");
      if (step === 2) return { text: "Ready." };
      if (step === 3) return contextTool("inspect");
      if (step === 4) {
        const text = lastResult(body);
        assert.ok(!text.includes(fixture.project));
        assert.doesNotMatch(text, /NEVER_INCLUDE/);
        const { candidates, cleanup } = JSON.parse(text);
        assert.equal(cleanup.candidateCount, 28);
        assert.equal(cleanup.shown, 24);
        assert.equal(cleanup.markLimit, 12);
        assert.equal(candidates.length, 24);
        assert.equal(candidates[0].command, "npm run build");
        assert.equal(candidates[0].laterCalls, 1);
        assert.equal(candidates[0].contentChanged, true);
        assert.ok(candidates[0].turnsAgo >= 5);
        const first = candidates.find((item) => item.call === "a");
        assert.equal(first.file, "server/index.ts");
        assert.equal(first.laterCalls, 1);
        assert.equal(first.contentChanged, true);
        assert.equal(candidates.find((item) => item.call === "b").file, "client/index.ts");
        for (const key of ["absolute", "home", "uri", "drive", "at"])
          assert.equal(candidates.find((item) => item.call === key).file, key + ".txt");
        assert.equal(candidates.find((item) => item.call === "before").laterCalls, 0);
        assert.ok(!candidates.some((item) => item.call === "newer"));
        ids = candidates.slice(-cleanup.markLimit).map((item) => item.id);
        return contextTool("mark", { ids });
      }
      assert.equal(step, 5);
      assert.match(lastResult(body), /Marked 12 results/);
      return { text: "Continue." };
    });
    await writeFile(join(fixture.project, "tiny.txt"), "OK");
    await fixture.launch("Open a session.");
    const session = SessionManager.open(await fixture.sessionFile());
    const assistant = session.getBranch().find((e) => e.message?.stopReason === "toolUse").message;
    function add(id, path, size, value = id) {
      const name = path ? "read" : "bash";
      const args = path ? { path } : { command: "npm run build" };
      session.appendMessage({ ...assistant, content: [{ type: "toolCall", id, name, arguments: args }] });
      session.appendMessage({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: "NEVER_INCLUDE " + value + "x".repeat(size) }],
        isError: false,
        timestamp: Date.now()
      });
    }
    for (let i = 0; i < 19; i++) add("old" + i, i + ".txt", 500);
    add("absolute", join(fixture.root, "NEVER_INCLUDE", "absolute.txt"), 1500);
    add("home", "~/NEVER_INCLUDE/home.txt", 1500);
    add("uri", "file:///NEVER_INCLUDE/uri.txt?NEVER_INCLUDE", 1500);
    add("drive", "Z:\\NEVER_INCLUDE\\drive.txt", 1500);
    add("at", "@" + join(fixture.root, "NEVER_INCLUDE", "at.txt"), 1500);
    add("a", join(fixture.project, "server/index.ts"), 8000);
    add("b", "client/index.ts", 7000);
    add("build", null, 12000);
    add("before", "index.ts", 6000, "same");
    // The next read becomes eligible between inspect and mark and displaces a displayed ID.
    add("newer", join(fixture.project, "server/index.ts"), 14000);
    add("rebuilt", null, 12000);
    session.appendCustomEntry("formicand-working-directory", {
      taskId: fixture.taskId,
      current: { directory: join(fixture.root, "checkout"), draftId: "b" }
    });
    add("after", "index.ts", 6000, "same");
    add("recent1", "one.txt", 500);
    add("recent2", "two.txt", 500);
    await fixture.launch("Inspect the evidence.", { resume: true });
    assert.deepEqual(
      markedEntries(await fixture.history()).map((entry) => entry.data.ids),
      [ids]
    );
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

test(
  "inspect leaves a full batch intact for a mark at the next step even with a retired override",
  { timeout: 60000 },
  async (t) => {
    let id;
    const fixture = await sessionContextFixture(
      t,
      (body, step) => {
        if (step <= 9) return read("chunk-" + (step - 1) + ".txt");
        if (step === 10) return contextTool("inspect", {}, 36000);
        if (step === 11) {
          assert.doesNotMatch(providerText(body), /Old tool result content cleared/);
          const { candidates } = JSON.parse(lastResult(body));
          id = candidates.find((item) => item.file === "chunk-3.txt").id;
          return contextTool("fold", { ids: [id], summary: "Checked file 3." }, 36000);
        }
        assert.equal(step, 12);
        const text = providerText(body);
        assert.match(lastResult(body), /Marked 1 result/);
        assert.doesNotMatch(text, /CHUNK_[0-3]_MARKER/);
        assert.match(text, /CHUNK_4_MARKER/);
        return { text: "Freed a full batch." };
      },
      { config: { contextTrim: false } }
    );
    for (const [index, chunk] of evidence().chunks.entries())
      await writeFile(join(fixture.project, "chunk-" + index + ".txt"), chunk);
    await fixture.launch("Mark and keep working.");
    const entries = await fixture.history();
    const results = entries.filter((entry) => entry.message?.role === "toolResult");
    assert.deepEqual(
      markedEntries(entries).map((entry) => entry.data),
      [{ ids: [id] }]
    );
    assert.deepEqual(editedIds(entries), [id, ...results.slice(0, 3).map((e) => e.id)]);
  }
);

for (const urgent of [false, true]) {
  test(
    "inspect cannot postpone " + (urgent ? "an urgent batch" : "cleanup twice in a row"),
    { timeout: 60000 },
    async (t) => {
      const fixture = await sessionContextFixture(t, (body, step) => {
        if (step <= 9) return read("chunk-" + (step - 1) + ".txt");
        if (step === 10) return contextTool("inspect", {}, urgent ? 53000 : 36000);
        if (!urgent && step === 11) {
          assert.doesNotMatch(providerText(body), /Old tool result content cleared/);
          assert.ok(JSON.parse(lastResult(body)).candidates.length);
          return contextTool("inspect", {}, 36000);
        }
        assert.equal(step, urgent ? 11 : 12);
        assert.match(providerText(body), /Old tool result content cleared/);
        const preview = body.messages.findLast((message) => message.role === "tool");
        const { candidates, cleanup } = JSON.parse(withoutMainState(providerText({ messages: [preview] })));
        assert.deepEqual(candidates, []);
        assert.ok(cleanup.candidateCount > 0);
        assert.match(cleanup.guidance, /continue/i);
        return { text: "Kept working." };
      });
      for (const [index, chunk] of evidence().chunks.entries())
        await writeFile(join(fixture.project, "chunk-" + index + ".txt"), chunk);
      await fixture.launch("Review candidates under pressure.");
      assert.equal(editedIds(await fixture.history()).length, urgent ? 1 : 4);
    }
  );
}

test("the preview cannot push a window over its pressure threshold", { timeout: 60000 }, async (t) => {
  const fixture = await sessionContextFixture(t, (body, step) => {
    if (step <= 9) return read("chunk-" + (step - 1) + ".txt");
    if (step === 10) return contextTool("inspect", {}, 52350);
    const tool = body.messages.findLast((message) => message.role === "tool");
    const text = withoutMainState(providerText({ messages: [tool] })).trim();
    const { context, cleanup, candidates } = JSON.parse(text);
    assert.equal(cleanup.candidateCount, 4);
    assert.ok(candidates.length && candidates.length < cleanup.candidateCount);
    assert.ok(context.used + Math.ceil(text.length / 4) <= context.capacity * 0.82);
    assert.doesNotMatch(providerText(body), /Old tool result content cleared/);
    assert.equal(step, 11);
    return { text: "Continue." };
  });
  for (const [index, chunk] of evidence().chunks.entries())
    await writeFile(join(fixture.project, "chunk-" + index + ".txt"), chunk);
  await fixture.launch("Review old results close to the threshold.");
});

test("marking one small batch still waits for 82 percent pressure", { timeout: 60000 }, async (t) => {
  let id;
  const fixture = await sessionContextFixture(t, (body, step) => {
    if (step === 1) return read("early.txt");
    if (step <= 6) return read("small.txt");
    if (step === 7) return contextTool("inspect");
    if (step === 8) {
      id = JSON.parse(lastResult(body)).candidates[0].id;
      return contextTool("mark", { ids: [id] }, 36000);
    }
    if (step === 9) {
      assert.match(lastResult(body), /Marked 1 result/);
      assert.match(providerText(body), /CHUNK_0_MARKER/);
      return read("small.txt", 51000);
    }
    if (step === 10) {
      assert.match(providerText(body), /CHUNK_0_MARKER/);
      assert.doesNotMatch(providerText(body), /clear_context inspect/);
      assert.match(providerText(body), /Automatic cleanup is active/);
      return read("small.txt", 53000);
    }
    assert.equal(step, 11);
    assert.doesNotMatch(providerText(body), /CHUNK_0_MARKER/);
    return { text: "Released under pressure." };
  });
  await writeFile(join(fixture.project, "early.txt"), evidence().chunks[0]);
  await writeFile(join(fixture.project, "small.txt"), "RECENT_MARKER");
  await fixture.launch("Check one file.");
  assert.deepEqual(editedIds(await fixture.history()), [id]);
});

test(
  "inspect limits shell previews, and only a delivered callback releases its dispatch",
  { timeout: 60000 },
  async (t) => {
    const commands = [
      "echo hello # plain " + "x".repeat(100),
      "cat a.txt\nNEXT_LINE",
      "curl -H 'Authorization: Bearer NOT_FOR_PREVIEW_1'",
      "ENV_TOKEN='NOT_FOR_PREVIEW_2 with spaces' node report.js",
      "demo --key NOT_FOR_PREVIEW_3",
      'demo --data \'{"client_secret":"NOT_FOR_PREVIEW_4"}\'',
      'run -Password "NOT_FOR_PREVIEW_5"'
    ];
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return read("tiny.txt");
      if (step === 2) return { text: "Ready." };
      if (step === 3) return contextTool("inspect");
      if (step === 4) {
        const last = lastResult(body);
        const { candidates } = JSON.parse(last);
        assert.doesNotMatch(last, /NOT_FOR_PREVIEW|NEXT_LINE|SECRET_RESULT/);
        assert.ok(!candidates.some((item) => item.call.startsWith("recent")));
        const shells = candidates.filter((item) => ["bash", "powershell"].includes(item.tool));
        assert.equal(shells.length, commands.length);
        assert.equal(shells[0].command.length, 80);
        assert.equal(shells[1].command, "cat a.txt");
        for (const item of shells) {
          assert.ok(item.command.length <= 80);
          assert.doesNotMatch(item.command, /[\r\n]/);
        }
        for (const item of shells.slice(2)) assert.match(item.command, /\[REDACTED\]/);
        return read("tiny.txt", 53000);
      }
      assert.equal(step, 5);
      const text = providerText(body);
      for (const name of ["waiting", "skill", "answer", "recent"])
        assert.ok(text.includes("SECRET_RESULT_" + name));
      assert.doesNotMatch(text, /SECRET_RESULT_finished/);
      return { text: "Kept the open call." };
    });
    await writeFile(join(fixture.project, "tiny.txt"), "OK");
    await fixture.launch("Open a session.");
    // Replay both platforms' command records without running the sample commands.
    const session = SessionManager.open(await fixture.sessionFile());
    const assistant = session.getBranch().find((e) => e.message?.stopReason === "toolUse").message;
    function add(id, name, args = {}, details = {}, size = 18000) {
      session.appendMessage({ ...assistant, content: [{ type: "toolCall", id, name, arguments: args }] });
      return session.appendMessage({
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        details,
        content: [{ type: "text", text: "SECRET_RESULT_" + id + " " + "a".repeat(size) }],
        isError: false,
        timestamp: Date.now()
      });
    }
    add("waiting", "call_subagent", {}, { callId: "pending" });
    add("skill", "load_skill");
    add("answer", "askhuman");
    const finished = add("finished", "call_subagent", {}, { callId: "done" });
    session.appendCustomMessageEntry("formicand-callback", "Done", true, {
      callId: "done",
      status: "succeeded"
    });
    for (const [i, command] of commands.entries())
      add("cmd" + i, i === commands.length - 1 ? "powershell" : "bash", { command }, {}, 500);
    for (let i = 0; i < 5; i++) add("recent" + i, "read", { path: "recent-" + i }, {}, i < 2 ? 5 : 1000);
    await fixture.launch("Check eligible results.", { resume: true });
    assert.deepEqual(editedIds(await fixture.history()), [finished]);
  }
);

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
