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
