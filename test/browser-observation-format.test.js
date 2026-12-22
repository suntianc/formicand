import { test } from "node:test";
import assert from "node:assert/strict";
import { handoffText } from "../dist/src/kit/browser/observation-format.js";

const input = { operation: "observe" };
const id = crypto.randomUUID() + "/19";
const snapshot = {
  title: "Page",
  text: '{"ok":false}',
  coverage: {
    scope: "document",
    matches: 3,
    renderedOnly: true,
    virtualized: true,
    crossOriginFrames: 2,
    closedShadowRoots: "excluded"
  },
  controls: [
    { role: "button", name: "Save", id },
    { role: "button", name: "Read", disabled: true }
  ],
  truncated: true,
  truncationReasons: ["limit", "scan"],
  nextCursor: crypto.randomUUID(),
  cursorKind: "ordinary"
};
const details = {
  ok: true,
  text: JSON.stringify(snapshot),
  pageId: crypto.randomUUID(),
  pageKind: "working",
  sourcePageId: crypto.randomUUID(),
  dispatchStatus: "not_sent"
};
test("only model-visible working observations are expanded, retaining IDs, source and coverage", () => {
  for (const data of [details, { ...details, transport: "extension" }]) {
    const result = handoffText(input, data);
    const { text, ...outer } = data;
    assert.deepEqual(JSON.parse(result.content[0].text), { ...outer, snapshot });
    assert.equal(result.details, data);
    assert.equal(result.details.text, text);
    assert.equal(JSON.parse(text).controls[0].id, id);
  }
});
test("region summaries and detail cursors remain scoped to their working snapshot", () => {
  const list = {
    regions: [{ role: "row", regionRef: "r_" + crypto.randomUUID(), label: "Invoice", context: "0120" }],
    coverage: snapshot.coverage,
    truncated: true,
    nextCursor: crypto.randomUUID(),
    cursorKind: "list"
  };
  for (const record of [list, { ...snapshot, cursorKind: "detail" }]) {
    const data = { ...details, text: JSON.stringify(record) };
    const result = handoffText(input, data);
    assert.deepEqual(JSON.parse(result.content[0].text).snapshot, record);
    assert.equal(result.details, data);
  }
});
test("legacy observations, field reads, source, attachments, malformed and failed replies stay intact", () => {
  for (const [cmd, overrides] of [
    [input, { text: "bad json" }],
    [input, { text: '{"controls":[]}' }],
    [input, { text: "{}" }],
    [input, { text: JSON.stringify({ ...snapshot, controls: [{ role: "button", name: "Save", id: 2 }] }) }],
    [input, { text: JSON.stringify({ ...snapshot, cursorKind: "list" }) }],
    [input, { text: JSON.stringify({ ...snapshot, nextCursor: undefined }) }],
    [
      input,
      { text: JSON.stringify({ ...snapshot, controls: [{ role: "button", name: "Save", id: "@2" }] }) }
    ],
    [
      input,
      {
        text: JSON.stringify({
          regions: [{ role: "row", regionRef: "h_bad" }],
          coverage: snapshot.coverage,
          truncated: false
        })
      }
    ],
    [input, { pageKind: "source" }],
    [input, { pageKind: undefined }],
    [input, { ok: false }],
    [input, { errorCode: "stale_cursor" }],
    [input, { image: "pixels" }],
    [input, { attachments: [{ type: "image" }] }],
    [{ ...input, query: { read: "value" } }, {}],
    [{ ...input, target: "source" }, {}],
    [{ operation: "click" }, {}]
  ]) {
    const data = { ...details, ...overrides };
    const result = handoffText(cmd, data);
    assert.equal(result.content[0].text, JSON.stringify(data));
    assert.equal(result.details, data);
    assert.equal(Boolean(result.isError), data.ok === false);
  }
});
