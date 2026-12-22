import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { checkPageCommand, negotiatedPageCapabilities } from "../dist/src/kit/browser/browser-observation.js";
import { handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";
import { negotiate, observationError } from "../scripts/browser-handoff/extension/page-identity.js";

test("browser group title schemas preserve Unicode validation without regex flags", () => {
  const schema = z.toJSONSchema(handoffInput);
  const variants = schema.oneOf.filter((variant) => variant.properties.groupName);
  assert.deepEqual(
    variants.map((variant) => variant.properties.operation.const),
    ["list", "open", "observe"]
  );
  const original = /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u;
  for (const variant of variants) {
    const pattern = new RegExp(variant.properties.groupName.pattern);
    for (let point = 0; point <= 0x10ffff; point++) {
      const title = `A${String.fromCodePoint(point)}B`;
      assert.equal(
        pattern.test(title),
        original.test(title),
        `${variant.properties.operation.const}: U+${point.toString(16)}`
      );
    }
  }
});

test("browser group titles retain trimming, length limits and control character rejection", () => {
  for (const title of ["收藏夹整理", "WorkBuddy 123 - 标签组", "浏览器 🧑🏽‍💻🚀", "pCcZlZp{}", "A".repeat(64)]) {
    assert.equal(handoffInput.parse({ operation: "list", groupName: title }).groupName, title);
  }
  assert.equal(handoffInput.parse({ operation: "list", groupName: "  我的收藏  " }).groupName, "我的收藏");
  assert.equal(handoffInput.parse({ operation: "list" }).groupName, undefined);
  for (const title of ["", "   ", "A".repeat(65)]) {
    assert.equal(handoffInput.safeParse({ operation: "list", groupName: title }).success, false);
  }
  for (let point = 0; point <= 0x2029; point++) {
    if (point > 0x1f && (point < 0x7f || point > 0x9f) && point !== 0x2028 && point !== 0x2029) continue;
    assert.equal(
      handoffInput.safeParse({ operation: "list", groupName: `A${String.fromCodePoint(point)}B` }).success,
      false,
      `U+${point.toString(16)}`
    );
  }
});

import { handoffCommand } from "../dist/src/kit/browser/windows-browser-handoff.js";

for (const [platform, schema] of Object.entries({ mac: handoffInput, windows: handoffCommand })) {
  test(platform + " regions require scoped working-page reads and reject mixed targets", () => {
    const pageId = crypto.randomUUID(),
      cmd = { operation: "observe", pageId };
    const list = { read: "regionList", role: "row", keyColumn: "订单号", name: "00120" };
    const within = { role: "row", name: "订单 120" };
    const ref = "r_" + crypto.randomUUID();
    const region = { read: "region", regionRef: ref };
    const keyed = { read: "region", keyColumn: "订单号", name: "00120" };
    const old = ["pageIdentity", "scopedObserve"];
    const features = [...old, "regionText", "partialName"];
    const pages = new Map([[pageId, { pageId, pageKind: "working" }]]);
    for (const q of [
      list,
      { ...list, exact: false, limit: 100 },
      { read: "regionList" },
      region,
      { read: "region", within },
      keyed,
      { ...keyed, role: "row", scope: "viewport" }
    ]) {
      const input = { ...cmd, query: q };
      assert.deepEqual(schema.parse(input), input);
      assert.equal(checkPageCommand(input, features, pages), undefined);
      assert.equal(observationError(input, features, true), undefined);
      assert.equal(checkPageCommand(input, old, pages).errorCode, "unsupported_capability");
      assert.equal(observationError(input, old, true).errorCode, "unsupported_capability");
      assert.equal(checkPageCommand(input, features, new Map()).errorCode, "working_page_required");
      assert.equal(observationError(input, features, false).errorCode, "working_page_required");
      assert.equal(schema.safeParse({ ...input, target: "source" }).success, false);
    }
    assert.equal(
      schema.parse({ ...cmd, query: { ...list, keyColumn: "  Order    ID " } }).query.keyColumn,
      "Order ID"
    );
    const incomplete = [...old, "regionText"];
    const partial = { ...cmd, query: { ...list, exact: false } };
    assert.equal(checkPageCommand(partial, incomplete, pages).errorCode, "unsupported_capability");
    assert.equal(observationError(partial, incomplete, true).errorCode, "unsupported_capability");
    for (const q of [
      { ...list, role: "form" },
      { ...list, within },
      { ...list, regionRef: ref },
      { ...list, keyColumn: " " },
      { ...list, keyColumn: 1 },
      { ...list, keyColumn: "3" },
      { ...list, keyColumn: "x".repeat(257) },
      { read: "regionList", exact: true },
      { read: "region" },
      { ...region, within },
      { ...region, limit: 1 },
      { ...region, name: "X" },
      { ...region, role: "row" },
      { ...region, exact: true },
      { ...region, keyColumn: "X" },
      { ...keyed, name: undefined },
      { ...keyed, within },
      { ...keyed, regionRef: ref },
      { ...keyed, role: "form" },
      { ...keyed, exact: false },
      { ...keyed, limit: 1 },
      { ...keyed, keyColumn: "3" },
      { ...region, regionRef: "h_0123456" },
      { ...region, within: { ...within, exact: false } },
      { regionRef: ref },
      { keyColumn: "ID" },
      { read: "value", name: "foo", keyColumn: "ID" }
    ]) {
      const input = { ...cmd, query: q };
      assert.equal(schema.safeParse(input).success, false, JSON.stringify(q));
      assert.equal(observationError(input, features, true)?.errorCode, "invalid_argument", JSON.stringify(q));
    }
    const continuation = { ...cmd, cursor: crypto.randomUUID() };
    for (const key of ["groupName", "frameRef", "cursorKind", "query", "target"]) {
      const mixed = { ...continuation, [key]: key === "query" ? list : "source" };
      assert.equal(schema.safeParse(mixed).success, false);
      assert.equal(observationError(mixed, features, true)?.errorCode, "invalid_argument");
    }
    // Older macOS receivers attached the task's group name to every message.
    assert.equal(observationError({ ...continuation, groupName: "Review" }, old, true), undefined);
    for (const elementId of [ref, "h_abcdef", "2", "@2"])
      assert.equal(
        checkPageCommand({ operation: "fill", pageId, elementId }, features, pages).dispatchStatus,
        "not_sent"
      );
  });
}
test("both peers negotiate regionText only with page identity and scoped observation", () => {
  for (const impl of [negotiate, negotiatedPageCapabilities]) {
    assert.deepEqual(impl(["regionText", "scopedObserve"]), []);
    assert.deepEqual(impl(["regionText", "pageIdentity"]), ["pageIdentity"]);
    const base = ["pageIdentity", "scopedObserve", "regionText"];
    assert.deepEqual(impl([...base, "frameInput", "frameObserve", "reusableRefs", "fillMany"]), base);
  }
});

for (const [name, schema] of Object.entries({ mac: handoffInput, windows: handoffCommand })) {
  test(
    name + " working observations distinguish scoped text, a named field and the original selection",
    () => {
      const observe = { operation: "observe", pageId: crypto.randomUUID() };
      for (const query of [
        { read: "text" },
        { read: "text", scope: "viewport" },
        { read: "text", scope: "document" },
        { name: "Notes", read: "value" },
        { name: "Notes", read: "value", scope: "viewport", exact: true },
        { name: "Order", role: "button", exact: false, limit: 1 }
      ]) {
        const cmd = { ...observe, query };
        assert.deepEqual(schema.parse(cmd), cmd);
      }
      const result = schema.safeParse({ ...observe, query: { read: "selection" } });
      assert.equal(result.success, false);
      assert.match(result.error.message, /target.*source/);
      const invalid = schema.safeParse({ ...observe, query: { read: "text" }, cursor: crypto.randomUUID() });
      assert.equal(invalid.success, false);
      assert.match(invalid.error.message, /cursor.*query|query.*cursor/);
    }
  );
}

for (const [name, schema] of Object.entries({ mac: handoffInput, windows: handoffCommand }))
  test(name + " request shapes protect source reads and guarded clicks", () => {
    const pageId = crypto.randomUUID(),
      observe = { operation: "observe", pageId },
      click = { operation: "click", pageId, elementId: "e1", desiredChecked: false };
    const query = {
      scope: "document",
      within: { role: "row", name: "Order 120" },
      role: "checkbox",
      name: "Notify",
      limit: 5
    };
    const source = { ...observe, target: "source", query: { read: "value", name: "Draft" } };
    for (const cmd of [
      source,
      { ...observe, target: "source" },
      { ...observe, target: "source", query: { read: "selection" } },
      { ...observe, query },
      { ...observe, cursor: crypto.randomUUID() },
      click
    ])
      assert.deepEqual(schema.parse(cmd), cmd);
    for (const cmd of [
      { ...observe, target: "source", cursor: crypto.randomUUID() },
      { ...source, query: { read: "value" } },
      { ...source, query: { scope: "document", name: "Draft" } },
      { ...source, query: { read: "value", name: "  " } },
      { ...source, query: { ...source.query, exact: false } },
      { ...source, query: { name: "Section", exact: false } },
      { ...observe, query: { exact: false } },
      { ...observe, query: { read: "value" } },
      { ...observe, query: { ...source.query, exact: false } },
      { ...observe, query: { ...source.query, scope: "document" } },
      { ...observe, query: { ...source.query, limit: 1 } },
      { ...observe, query, cursor: crypto.randomUUID() },
      { ...observe, query: { limit: 101 } },
      { ...click, target: "source" },
      { ...click, double: true },
      { ...click, button: "right" },
      { ...click, expectDownload: true }
    ])
      assert.equal(schema.safeParse(cmd).success, false, JSON.stringify(cmd));
  });

test("only a live original on the same connection can resolve a working copy's source", () => {
  const input = { operation: "observe", pageId: "copy", target: "source" };
  const capabilities = ["pageIdentity", "scopedObserve", "sourceRead"];
  const pages = new Map([["copy", { pageId: "copy", pageKind: "working", sourcePageId: "a" }]]);
  const denied = () => checkPageCommand(input, capabilities, pages);
  assert.equal(denied().sourcePageId, undefined);
  pages.set("a", { pageId: "a", pageKind: "working" });
  assert.equal(denied().sourcePageId, undefined);
  pages.set("a", { pageId: "a", pageKind: "source" });
  assert.equal(denied().errorCode, "source_required");
  assert.equal(denied().sourcePageId, "a");
  assert.equal(checkPageCommand(input, ["pageIdentity"], pages).sourcePageId, undefined);
});

test("new working-page queries fail before dispatch on an old peer or an unintended tab", () => {
  const old = ["pageIdentity", "scopedObserve", "sourceRead"];
  const pages = new Map([
    ["working", { pageId: "working", pageKind: "working" }],
    ["source", { pageId: "source", pageKind: "source" }]
  ]);
  const value = { operation: "observe", pageId: "working", query: { read: "value", name: "Notes" } };
  const source = { operation: "observe", pageId: "source", target: "source" };
  assert.equal(checkPageCommand(source, old, pages), undefined);
  assert.equal(checkPageCommand(source, ["pageIdentity"], pages)?.errorCode, "unsupported_capability");
  assert.equal(checkPageCommand({ ...source, pageId: "working" }, old, pages)?.errorCode, "source_required");
  const partial = { ...value, query: { exact: false, name: "Edit" } };
  const available = negotiatedPageCapabilities([...old, "workingValue", "partialName"]);
  for (const input of [value, partial]) {
    const denied = checkPageCommand(input, old, pages);
    assert.equal(denied?.errorCode, "unsupported_capability");
    assert.equal(denied.dispatchStatus, "not_sent");
    assert.equal(checkPageCommand(input, available, pages), undefined);
  }
  for (const pageId of ["source", "unlisted"]) {
    const denied = checkPageCommand({ ...value, pageId }, available, pages);
    assert.equal(denied?.errorCode, "working_page_required");
    assert.equal(denied.dispatchStatus, "not_sent");
  }
  assert.equal(checkPageCommand({ ...value, pageId: "source", target: "source" }, old, pages), undefined);
});
