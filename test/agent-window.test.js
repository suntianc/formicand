import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseHTML } from "linkedom";
import { windowPage, windowPresets, windowTokens } from "../scripts/agent-window-assets.mjs";

const defined = (css) => new Set([...css.matchAll(/^\s*(--[\w-]+):/gm)].map(([, name]) => name));

test("the built pairing page resolves its icons locally, including device and pairing state changes", async () => {
  const { document } = parseHTML(await windowPage());
  const targets = [...document.querySelectorAll("use")].map((use) => use.getAttribute("href"));
  for (const href of [
    ...targets,
    "#i-copy",
    "#i-timer",
    "#i-timer-off",
    "#i-smartphone",
    "#i-tablet",
    "#i-cpu",
    "#i-circle-check",
    "#i-eye-off"
  ]) {
    assert.equal(document.querySelectorAll(`symbol${href}`).length, 1, href);
  }
});

test("the pairing window uses only Formicand's tokens and its own few", async () => {
  const [tokens, own, script] = await Promise.all([
    windowTokens(),
    readFile("agent/window/window.css", "utf8"),
    readFile("agent/window/window.js", "utf8")
  ]);
  const set = [...script.matchAll(/setProperty\("(--[\w-]+)"/g)].map(([, name]) => name);
  const known = new Set([...defined(tokens), ...defined(own), ...set]);
  const used = new Set([...own.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name));
  assert.deepEqual(
    [...used].filter((name) => !known.has(name)),
    []
  );
  // Sizes and durations come from the scale, not raw values.
  assert.deepEqual(own.match(/font(?:-size)?:[^;]*\d+(?:\.\d+)?px/g) ?? [], []);
  assert.deepEqual(own.match(/\b\d+m?s\b/g) ?? [], []);
  // The light theme carries its own values for the colours the window reads.
  const light = defined(tokens.slice(tokens.indexOf("@media (prefers-color-scheme: light)")));
  for (const name of ["--color-bg", "--color-text", "--color-surface", "--color-line", "--color-accent"])
    assert.ok(light.has(name), name);
  // Once the script sets data-scheme the attribute decides, so a system change
  // keeps the old colours until the script spreads the new ones over them.
  assert.match(tokens, /@media \(prefers-color-scheme: light\) \{\n {2}:root:not\(\[data-scheme\]\)/);
  const chosen = defined(tokens.slice(tokens.indexOf(':root[data-scheme="light"]')));
  for (const name of ["--color-bg", "--color-text", "--color-surface", "--color-line", "--color-accent"])
    assert.ok(chosen.has(name), name);
});

test("the pairing window's presets are Formicand's, each with its logo", async () => {
  const [presets, { PROVIDER_PRESETS }, page] = await Promise.all([
    windowPresets(),
    import("../web/assets/model-provider-presets.js"),
    readFile("agent/window/index.html", "utf8")
  ]);
  assert.deepEqual(
    presets.map((preset) => preset.id),
    PROVIDER_PRESETS.map((preset) => preset.id)
  );
  for (const preset of presets) await readFile(`web/assets/brand/providers/${preset.logo}.svg`);
  assert.ok(page.indexOf('src="presets.js"') < page.indexOf('src="window.js"'));
  assert.ok(page.indexOf('href="tokens.css"') < page.indexOf('href="window.css"'));
});
