import assert from "node:assert/strict";
import test from "node:test";
import { createComputerView, outline } from "../dist/src/kit/computer/computer-view.js";

const el = (elementId, fields = {}) => ({
  elementId,
  role: "AXGroup",
  name: "",
  enabled: true,
  actions: [],
  ...fields
});
const tree = (elements, truncated = false) => ({ available: true, truncated, elements });
const window = (extra = []) => [
  el("e1", { role: "AXWindow", name: "Editor" }),
  el("e2", { parentId: "e1" }),
  el("e3", { parentId: "e2", role: "AXButton", name: "Save", actions: ["press"] }),
  el("e4", { parentId: "e2", role: "AXTextField", name: "Title", value: "Draft", actions: ["set_value"] }),
  el("e5", { parentId: "e2", role: "AXButton", name: "Publish", enabled: false }),
  ...extra
];

test("the outline lists one control per line and folds unnamed containers", () => {
  const { text, lines } = outline(window());
  assert.equal(
    text,
    [
      'e1 Window "Editor"',
      '  e3 Button "Save" [press]',
      '  e4 TextField "Title" = "Draft" [set_value]',
      '  e5 Button "Publish" (disabled)'
    ].join("\n")
  );
  assert.equal(lines.has("e2"), false);
});

test("later observations show only changes, and a large change or a request shows everything", () => {
  const view = createComputerView();
  const first = view.render({ accessibility: tree(window()) }, { sessionId: "s" });
  assert.equal(first.accessibility.view, "full");
  const same = view.render({ accessibility: tree(window()) }, { sessionId: "s" });
  assert.deepEqual(same.accessibility, {
    available: true,
    truncated: false,
    view: "changes",
    text: "与上次观察相比没有变化"
  });
  const edited = window();
  edited[3] = { ...edited[3], value: "Final" };
  edited.splice(4, 1);
  const changed = view.render(
    { accessibility: tree([...edited, el("e6", { parentId: "e1", role: "AXStaticText", name: "Saved" })]) },
    { sessionId: "s" }
  );
  assert.equal(
    changed.accessibility.text,
    [
      "与上次观察相比（~ 有变化，+ 新出现）：",
      '~ e4 TextField "Title" = "Final" [set_value]',
      '+ e6 StaticText "Saved"',
      "已消失：e5"
    ].join("\n")
  );
  // A truncated tree may not reach a control, so it reports no removals.
  const truncated = view.render({ accessibility: tree(window().slice(0, 3), true) }, { sessionId: "s" });
  assert.equal(truncated.accessibility.view, "changes");
  assert.doesNotMatch(truncated.accessibility.text, /已消失/);
  assert.equal(
    view.render({ accessibility: tree(window()) }, { sessionId: "s", full: true }).accessibility.view,
    "full"
  );
  assert.equal(
    view.render({ accessibility: tree(window()) }, { sessionId: "other" }).accessibility.view,
    "full"
  );
  const replaced = window().map((element) => ({ ...element, name: element.name && element.name + "!" }));
  assert.equal(view.render({ accessibility: tree(replaced) }, { sessionId: "s" }).accessibility.view, "full");
});

test("a later page is shown in full without replacing the baseline, and repeated pixels are flagged", () => {
  const view = createComputerView();
  view.render({ image: "AAAA", accessibility: tree(window()) }, { sessionId: "s" });
  const page = view.render(
    {
      image: "AAAA",
      accessibility: tree([el("e9", { role: "AXButton", name: "Next", actions: ["press"] })])
    },
    { sessionId: "s", paged: true }
  );
  assert.equal(page.accessibility.view, "full");
  assert.equal(page.imageUnchanged, false);
  const after = view.render({ image: "AAAA", accessibility: tree(window()) }, { sessionId: "s" });
  assert.equal(after.accessibility.text, "与上次观察相比没有变化");
  assert.equal(after.imageUnchanged, true);
  assert.equal(
    view.render({ image: "BBBB", accessibility: tree(window()) }, { sessionId: "s" }).imageUnchanged,
    false
  );
  assert.equal(view.render({ image: "BBBB" }, { sessionId: "s", full: true }).imageUnchanged, false);
  assert.equal(
    view.render({ image: "BBBB", accessibility: tree([]) }, { sessionId: "s" }).accessibility,
    undefined
  );
});
