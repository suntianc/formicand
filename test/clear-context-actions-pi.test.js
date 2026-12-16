import assert from "node:assert/strict";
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
