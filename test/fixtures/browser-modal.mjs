import assert from "node:assert/strict";
import { ObservationChange } from "../../dist/src/kit/browser/observation-change.js";

// Native showModal() blocks the rest of its document even with no inert attribute.
export async function verifyModalScope(tab, run, inspect, pageId) {
  await tab.evaluate(() => {
    document.body.innerHTML = `<button>Apply</button><p>Previous view</p>
      <select aria-label="Background"><option>A</option><option>B</option></select>
      <dialog aria-label="Confirm"><p>Final review</p><button>Apply</button></dialog>
      <dialog aria-label="Edit"><p>Editing</p><button>Apply</button></dialog>`;
    window.hits = [];
    for (const button of document.querySelectorAll("button"))
      button.onclick = (e) => hits.push([button.parentElement.getAttribute("aria-label"), e.isTrusted]);
    document.querySelector('[aria-label="Edit"]').show();
  });
  const query = { role: "button", name: "Apply" };
  assert.equal((await inspect({ query })).coverage.matches, 2, "modeless background remains available");
  await tab.evaluate(() => document.querySelector('[aria-label="Edit"]').close());
  const watch = new ObservationChange(pageId);
  try {
    const absent = await watch.run(() =>
      inspect({ query: { ...query, within: { role: "dialog", name: "Edit" } } })
    );
    assert.equal(absent.coverage.matches, 0);
    await tab.evaluate(() => document.querySelector('[aria-label="Edit"]').showModal());
    await watch.wait(3000, 10, AbortSignal.timeout(1500));
  } finally {
    watch.dispose();
  }
  const modal = await inspect({});
  assert.deepEqual(
    modal.controls.map((c) => c.name),
    ["Apply"]
  );
  assert.match(modal.text, /Editing/);
  assert.doesNotMatch(modal.text, /Previous view/);
  assert.equal(modal.coverage.modal, true);
  const named = await inspect({ query: { ...query, within: { role: "dialog", name: "Edit" } } });
  assert.equal(named.coverage.matches, 1);
  assert.equal((await run({ operation: "click", elementId: named.controls[0].id })).dispatchStatus, "sent");
  assert.deepEqual(await tab.evaluate(() => hits), [["Edit", true]]);
  await tab.evaluate(() => {
    document.querySelector('[aria-label="Confirm"]').showModal();
    document.activeElement.blur();
  });
  const top = await inspect({});
  assert.match(top.text, /Final review/);
  assert.doesNotMatch(top.text, /Editing/);
  assert.equal((await inspect({ query })).coverage.matches, 1);
  await tab.evaluate(() => document.querySelectorAll("dialog").forEach((d) => d.close()));
  const [open] = (await inspect({ query: { name: "Background" } })).controls;
  assert.ok(open.id);
  await tab.evaluate(() => document.querySelector("dialog").showModal());
  const stale = await run({ operation: "select", elementId: open.id, value: "B" });
  assert.equal(stale.dispatchStatus, "not_sent");
  assert.equal(await tab.locator("select").inputValue(), "A");
  await tab.evaluate(() => {
    document.body.inert = true;
    document
      .querySelector("dialog")
      .insertAdjacentHTML("beforeend", "<button inert>Unavailable</button><p data-private>Private</p>");
  });
  const escaped = await inspect({});
  assert.deepEqual(
    escaped.controls.map((c) => c.name),
    ["Apply"]
  );
  assert.match(escaped.text, /Final review/);
  assert.doesNotMatch(escaped.text, /Private|Unavailable|Previous view/);
  await tab.evaluate(() => {
    document.body.inert = false;
    document.querySelector("dialog").close();
    const root = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    root.innerHTML = "<dialog><button>Apply</button><button>In shadow</button></dialog>";
    root.querySelector("dialog").showModal();
  });
  const shadow = await inspect({});
  assert.equal(shadow.controls.length, 2);
  assert.ok(shadow.controls.every((c) => c.context?.includes("shadow:")));
  await tab.evaluate(() => {
    document.body.innerHTML = `<button>Outside frame</button><iframe srcdoc="<button>Inert</button><dialog><button>Inside frame</button></dialog>"></iframe>`;
  });
  await tab.frameLocator("iframe").getByText("Inert").waitFor();
  await tab.evaluate(() =>
    document.querySelector("iframe").contentDocument.querySelector("dialog").showModal()
  );
  const frame = await inspect({});
  assert.deepEqual(frame.controls.map((c) => c.name).sort(), ["Inside frame", "Outside frame"]);
}
