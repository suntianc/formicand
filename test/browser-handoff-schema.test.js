import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";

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

for (const [name, schema] of Object.entries({ mac: handoffInput, windows: handoffCommand })) {
  test(
    name +
      " working text observations keep their scope, while original-only reads identify the missing target",
    () => {
      const observe = { operation: "observe", pageId: crypto.randomUUID() };
      for (const query of [
        { read: "text" },
        { read: "text", scope: "viewport" },
        { read: "text", scope: "document" }
      ]) {
        const cmd = { ...observe, query };
        assert.deepEqual(schema.parse(cmd), cmd);
      }
      for (const read of ["selection", "value"]) {
        const result = schema.safeParse({ ...observe, query: { read, name: "Notes" } });
        assert.equal(result.success, false);
        assert.match(result.error.message, /target.*source/);
        if (read === "value") assert.match(result.error.message, /valueMatchesInput/);
      }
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
      { ...observe, target: "source", query: { read: "selection" } },
      { ...observe, query },
      { ...observe, cursor: crypto.randomUUID() },
      click
    ])
      assert.deepEqual(schema.parse(cmd), cmd);
    for (const cmd of [
      { ...observe, target: "source" },
      { ...source, query: { read: "value" } },
      { ...source, query: { scope: "document", name: "Draft" } },
      { ...source, query: { read: "value", name: "  " } },
      { ...observe, query: source.query },
      { ...observe, query, cursor: crypto.randomUUID() },
      { ...observe, query: { limit: 101 } },
      { ...click, target: "source" },
      { ...click, double: true },
      { ...click, button: "right" },
      { ...click, expectDownload: true }
    ])
      assert.equal(schema.safeParse(cmd).success, false, JSON.stringify(cmd));
  });
