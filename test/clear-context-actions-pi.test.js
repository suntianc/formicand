import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { providerText, sessionContextFixture } from "./fixtures/session-context-pi.mjs";

test("only an explicit window action can start a handoff", { timeout: 60000 }, async (t) => {
  const attempts = [{}, { reason: "No action" }, { action: "mark" }, { action: "window", ids: ["x"] }];
  const fixture = await sessionContextFixture(t, (body, step) => {
    if (step > 1) {
      const last = body.messages.at(-1);
      assert.equal(last.role, "tool");
      assert.match(providerText({ messages: [last] }), /action|ids/i);
    }
    return step <= attempts.length
      ? { name: "clear_context", arguments: attempts[step - 1] }
      : { text: "Still here." };
  });
  await fixture.launch("Check the context tool arguments.");
  const entries = await fixture.history();
  assert.equal(fixture.summaries.length, 0);
  assert.equal(entries.filter((e) => e.type === "compaction").length, 0);
  assert.equal(
    entries.filter((e) => e.message?.role === "toolResult" && e.message.isError).length,
    attempts.length
  );
});

for (const scenario of ["choice", "already inspected", "duplicates", "too little", "pressure"]) {
  test("capacity guidance with " + scenario, { timeout: 60000 }, async (t) => {
    const read = (path, usage) => ({ name: "read", arguments: { path }, usage });
    const fixture = await sessionContextFixture(t, (body, step) => {
      if (step === 1) return read("first.txt");
      if (step === 2) return read(scenario === "duplicates" ? "first.txt" : "second.txt");
      if (step < 7) return read("tiny.txt");
      if (step === 7 && scenario === "already inspected")
        return { name: "clear_context", arguments: { action: "inspect" }, usage: 49000 };
      if (step === 7) return read("tiny.txt", scenario === "pressure" ? 53000 : 49000);
      const text = providerText(body);
      if (scenario === "already inspected") {
        assert.doesNotMatch(text, /clear_context inspect/);
        if (step === 8) {
          assert.match(text, /first\.txt/);
          assert.doesNotMatch(text, /Context capacity:/);
          return read("tiny.txt", 50000);
        }
        assert.equal(step, 9);
        return { text: "Already considered the evidence." };
      }
      if (scenario === "choice") {
        assert.match(text, /clear_context inspect/);
        assert.match(text, /one batch/);
      } else {
        assert.doesNotMatch(text, /clear_context inspect/);
        assert.match(text, scenario === "duplicates" ? /Automatic cleanup is active/ : /session_notes/);
      }
      if (step === 8) return read("tiny.txt", scenario === "pressure" ? 54000 : 50500);
      assert.equal(step, 9);
      assert.equal(text.split("Context capacity:").length - 1, 1);
      return { text: "Continue the task." };
    });
    const size = scenario === "too little" || scenario === "pressure" ? 1200 : 15000;
    for (const file of ["first.txt", "second.txt", "tiny.txt"])
      await writeFile(join(fixture.project, file), file === "tiny.txt" ? "OK" : file + "x".repeat(size));
    await fixture.launch("Inspect evidence and continue.");
    const history = await fixture.history();
    assert.equal(history.filter((e) => e.type === "context_edit").length, 0);
  });
}
