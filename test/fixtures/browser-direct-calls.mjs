import assert from "node:assert/strict";
import { handoffCalls } from "../../dist/src/kit/browser/handoff-calls.js";
import { handoffFeedback } from "../../dist/src/kit/browser/browser-observation.js";

// Exercise what a model gets from single calls through the installed extension.
export async function verifyDirectCalls({ execute, url, context }) {
  const call = handoffCalls();
  const run = async (command) => handoffFeedback(command, await call(command, execute, { script: false }));
  const opened = await run({ operation: "open", url: url + "/direct" });
  assert.ok(opened.ok, opened.text);
  const { pageId } = opened;
  assert.equal(JSON.parse((await run({ operation: "observe", pageId })).text).title, "Probe");
  const tab = context.pages().find((page) => page.url() === url + "/direct");
  await tab.evaluate(() => {
    document.body.innerHTML =
      "<p>0 saved</p><input aria-label=Note><select aria-label=Size><option value=s>S</option><option value=l>L</option></select>" +
      "<label><input type=checkbox>Agree</label><button id=now>Now</button><button id=later>Later</button>" +
      "<button id=none>Nothing</button><button id=ask>Ask</button><button id=soon>Soon</button>" +
      "<a href='/done?step=1'>Next</a><a href='/preview' target=_blank>Preview</a>";
    const text = document.querySelector("p");
    const on = (id, action) => document.getElementById(id).addEventListener("click", action);
    window.clicks = 0;
    on("now", () => (text.textContent = ++window.clicks + " saved"));
    on("later", (event) => {
      event.target.disabled = true;
      setTimeout(() => {
        event.target.disabled = false;
        text.textContent = "Later saved";
      }, 700);
    });
    on("none", () => ++window.clicks);
    on("ask", () => (window.answer = confirm("Sure?")));
    on("soon", () => setTimeout(() => confirm("Soon?"), 60));
  });
  let view = JSON.parse((await run({ operation: "observe", pageId })).text);
  const idOf = (name) => view.controls.find((control) => control.name === name).id;
  const step = async (operation, name, more) => {
    const result = await run({ operation, pageId, elementId: idOf(name), ...more });
    assert.equal(result.ok, true, result.text);
    view = result.snapshot ?? view;
    return result;
  };
  // Each result alone is enough for the next call.
  const filled = await step("fill", "Note", { value: "14 天" });
  assert.equal(filled.valueMatchesInput, true);
  await step("select", "Size", { value: "l" });
  assert.deepEqual(view.controls.find((control) => control.name === "Size").selectedOptions, ["L"]);
  const agreed = await step("click", "Agree", { desiredChecked: true });
  assert.equal(agreed.check.status, "condition_met");
  const already = await step("click", "Agree", { desiredChecked: true });
  assert.equal(already.dispatchStatus, "not_sent");
  assert.equal((await step("click", "Now")).next, "continue");
  assert.match(view.text, /1 saved/);
  await step("click", "Later");
  assert.match(view.text, /Later saved/);
  const nothing = await step("click", "Nothing");
  assert.equal(nothing.next, "observe");
  assert.match(nothing.text, /尚无变化/);
  assert.equal(await tab.evaluate(() => window.clicks), 2);

  // A new tab or a dialog is the answer itself. A later dialog is why the page could not be read.
  const started = Date.now();
  const asked = await step("click", "Ask");
  assert.match(asked.text, /确认框：「Sure\?」/);
  assert.equal(asked.snapshot, undefined);
  assert.ok(Date.now() - started < 5000);
  assert.ok((await run({ operation: "dialog", pageId, accept: true })).ok);
  assert.equal(await tab.evaluate(() => window.answer), true);
  view = JSON.parse((await run({ operation: "observe", pageId })).text);
  const soon = await step("click", "Soon");
  assert.match(soon.observationError ?? soon.text, /确认框：「Soon\?」/);
  assert.equal(soon.dispatchStatus, "sent");
  assert.ok((await run({ operation: "dialog", pageId, accept: false })).ok);
  view = JSON.parse((await run({ operation: "observe", pageId })).text);
  const preview = await step("click", "Preview");
  assert.match(preview.text, /list/);
  assert.equal(preview.snapshot, undefined);
  view = JSON.parse((await run({ operation: "observe", pageId })).text);
  const next = await step("click", "Next");
  assert.equal(next.snapshot.title, "Done");
  assert.match(next.snapshot.text, /step=1/);
  assert.equal(next.next, "continue");
}
