import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseHTML } from "linkedom";
import { SaxesParser } from "saxes";
import { fileIcon } from "../web/assets/ui/file-icons.js";
import { fileSymbol, sentAttachments } from "../web/assets/ui/attachment-cards.js";
import { icon, sidebarIcons } from "../scripts/browser-handoff/extension/sidebar-ui.js";
import { readUiIcons, uiSymbols } from "../scripts/ui-icons.mjs";

const sidebar = "scripts/browser-handoff/extension/sidebar.html";
const gallery = "design/exports/formicand-icons/index.html";

test("an isolated sprite includes alias targets once and rejects a missing target", async () => {
  const icons = await readUiIcons();
  const { document } = parseHTML("<svg>" + uiSymbols(icons, ["arrow", "arrow-up-right", "arrow"]) + "</svg>");
  const target = document.querySelector("#i-arrow use").getAttribute("href");
  assert.equal(document.querySelectorAll(target).length, 1);
  assert.equal(document.querySelectorAll("symbol").length, 2);
  icons.delete(target.slice(3));
  assert.throws(() => uiSymbols(icons, ["arrow"]), /i-arrow-up-right/);
});

test("sidebar controls, including dynamic states, resolve locally and keep the two arrow directions", async (t) => {
  const { document } = parseHTML(await readFile(sidebar, "utf8"));
  const previous = globalThis.document;
  t.after(() => {
    if (previous) globalThis.document = previous;
    else delete globalThis.document;
  });
  globalThis.document = document;
  const names = new Set([...document.querySelectorAll("[data-icon]")].map((el) => el.dataset.icon));
  for (const name of [...names, ...Object.keys(sidebarIcons)]) {
    const svg = icon(name);
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    const href = svg.querySelector("use").getAttribute("href");
    assert.equal(document.querySelectorAll("symbol" + href).length, 1, name);
  }
  const fill = icon("fill").querySelector("use");
  const external = icon("external").querySelector("use");
  assert.equal(fill.getAttribute("href"), external.getAttribute("href"));
  assert.notEqual(fill.getAttribute("transform"), external.getAttribute("transform"));
});

test("each gallery tile points to a distinct glyph, including the clock and computer list", async () => {
  const { document } = parseHTML(await readFile(gallery, "utf8"));
  const names = new Set();
  for (const tile of document.querySelectorAll(".tile")) {
    const name = tile.dataset.name;
    assert.equal(tile.querySelector("use").getAttribute("href"), "#i-" + name);
    assert.ok(document.getElementById("i-" + name), name);
    assert.ok(!names.has(name), name);
    names.add(name);
  }
  assert.ok(names.has("clock") && names.has("nodes"));
  assert.equal(document.querySelector("#count").textContent, names.size + " / " + names.size);
});

test("sync check reports stale standalone pages without writing and a resync repairs them", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "formicand-ui-icons-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = "scripts/sync-ui-icons.mjs";
  for (const file of [
    script,
    "scripts/ui-icons.mjs",
    "scripts/browser-handoff/extension/sidebar-ui.js",
    "scripts/browser-handoff/extension/tool-labels.js",
    "web/index.html",
    "web/assets/formicand.css",
    "web/assets/file-icons.svg",
    "web/assets/ui/file-icons.js",
    "web/assets/ui/icons.js",
    "web/assets/ui/html.js",
    sidebar,
    "site/index.html",
    "site/real-ui.html",
    gallery
  ]) {
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(file, dest);
  }
  await writeFile(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  const clean = run("--check");
  assert.equal(clean.status, 0, clean.stderr);
  const file = join(cwd, sidebar);
  const original = await readFile(file, "utf8");
  const stale = original.replace('id="i-locate"', 'id="stale"');
  await writeFile(file, stale);
  const check = run("--check");
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /sidebar\.html/);
  assert.equal(await readFile(file, "utf8"), stale);
  const repair = run();
  assert.equal(repair.status, 0, repair.stderr);
  assert.equal(await readFile(file, "utf8"), original);
  assert.equal(run("--check").status, 0);
});

test("every file in the gallery has two self-contained sprite sizes with valid vector references", async () => {
  const sprite = await readFile("web/assets/file-icons.svg", "utf8");
  const ids = new Set();
  const symbols = new Set();
  const references = new Set();
  const parser = new SaxesParser();
  parser.on("opentag", ({ name, attributes }) => {
    if (attributes.id) {
      assert.ok(!ids.has(attributes.id), attributes.id);
      ids.add(attributes.id);
    }
    if (name === "symbol") symbols.add(attributes.id);
    if (name === "use") references.add(attributes.href);
    assert.ok(!["image", "text", "script", "foreignObject"].includes(name), name);
  });
  parser.write(sprite).close();
  for (const href of references) assert.ok(href.startsWith("#") && ids.has(href.slice(1)), href);
  const { document } = parseHTML(await readFile(gallery, "utf8"));
  const tiles = document.querySelectorAll("#files .tile");
  assert.ok(tiles.length);
  for (const tile of tiles) {
    for (const suffix of ["", "-small"]) {
      const id = "i-" + tile.dataset.name + suffix;
      assert.ok(symbols.delete(id), id);
      assert.ok(document.getElementById(id), id);
    }
  }
  assert.equal(symbols.size, 0);
});

test("cards use the large version of the same file icon and keep thumbnail and download actions", () => {
  for (const file of [
    { name: "演示.pptx" },
    { name: "budget.xlsx" },
    { name: "src/router.ts" },
    { name: ".env.production" },
    { name: "data.zip" },
    { name: "photo.jpg", reference: true },
    { name: "releases.pdf", kind: "directory" }
  ]) {
    const small = fileIcon(file.name, { directory: file.kind === "directory" });
    const { document } = parseHTML(small + fileSymbol(file));
    const target = (selector) => document.querySelector(selector + " use").getAttribute("href");
    assert.equal(target(".file-icon"), target(".att-mark") + "-small", file.name);
    if (file.kind === "directory") assert.match(target(".att-mark"), /#i-type-folder$/);
  }
  const { document } = parseHTML(
    sentAttachments([
      { name: "photo.jpg", uploadId: "image" },
      { name: "archive.zip", uploadId: "data" }
    ])
  );
  assert.ok(document.querySelector('button[data-upload-preview="image"] img[data-upload-src="image"]'));
  assert.ok(document.querySelector('a[download="archive.zip"] use[href$="#i-type-archive"]'));
});
