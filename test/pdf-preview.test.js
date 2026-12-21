import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { attachmentPreview } from "../dist/src/kit/attachments/preview.js";
import { readAttachment } from "../dist/src/kit/attachments/reader.js";
import { readFilePreview } from "../dist/src/workspace/file-preview.js";
import { twoPagePdf } from "./fixtures/two-page-pdf.mjs";

test("PDF text for agents uses checked bytes, including pagination and empty pages, without a Python helper", async () => {
  const input = {
    absolutePath: "missing.pdf",
    bytes: twoPagePdf(),
    file: { kind: "pdf", mimeType: "application/pdf" }
  };
  const read = (options = {}) => readAttachment(input, { harnessRoot: "missing-parser", ...options });
  const all = await read();
  assert.equal(all.pages, 2);
  assert.match(all.text, /第 1 页\]\n中文/);
  assert.match(all.text, /第 2 页\].*render=true/s);
  assert.doesNotMatch((await read({ page: 1 })).text, /第 2 页/);
  const first = await read({ limit: 8 });
  const rest = await read({ offset: first.nextOffset });
  assert.equal(first.text + rest.text, all.text);
  assert.equal(rest.nextOffset, null);
  await assert.rejects(read({ page: 3 }), /页码/);
  await assert.rejects(read({ page: 0 }), /页码/);
  await assert.rejects(readAttachment({ ...input, bytes: Buffer.from("bad") }), /损坏/);
});

test("PDF previews render the selected page locally and use checked attachment bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-pdf-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = twoPagePdf();
  const file = {
    absolutePath: join(root, "sample.pdf"),
    name: "sample.pdf",
    size: bytes.length,
    harnessRoot: root
  };
  const metadata = await readFilePreview(file);
  assert.equal(metadata.previewKind, "pdf");
  assert.equal(metadata.image, undefined);
  await writeFile(file.absolutePath, bytes);
  const first = await readFilePreview({ ...file, page: 1 });
  assert.equal(first.pages, 2);
  assert.equal(first.page, 1);
  assert.equal(first.mimeType, "application/pdf");
  const red = PNG.sync.read(Buffer.from(first.image, "base64"));
  assert.deepEqual([...red.data.subarray(0, 4)], [255, 0, 0, 255]);
  const hasInk = (area) => area.some((value, index) => index % 4 === 0 && value < 100);
  const middle = red.data.length / 2;
  assert.ok(hasInk(red.data.subarray(0, middle)), "missing Chinese glyphs");
  assert.ok(hasInk(red.data.subarray(middle)), "missing form field");

  await writeFile(file.absolutePath, "%PDF-1.4 broken");
  const second = await readFilePreview({ ...file, page: 2, bytes });
  assert.equal(second.page, 2);
  const blue = PNG.sync.read(Buffer.from(second.image, "base64"));
  assert.deepEqual([blue.width, blue.height], [2048, 1024]);
  assert.deepEqual([...blue.data.subarray(0, 4)], [0, 0, 255, 255]);

  const input = {
    absolutePath: file.absolutePath,
    bytes,
    file: { kind: "pdf", mimeType: "application/pdf" }
  };
  const queen = await attachmentPreview(input, new URLSearchParams("page=2&render=1"));
  assert.equal(queen.mimeType, "image/png");
  assert.equal(queen.image, second.image);
  const model = await readAttachment(input, { page: 2, render: true, supportsImages: true });
  assert.equal(PNG.sync.read(Buffer.from(model.image, "base64")).width, 1600);
});

test("PDF previews distinguish unreadable files, broken data and out-of-range pages", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-pdf-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = { absolutePath: join(root, "missing.pdf"), name: "missing.pdf", size: 12, page: 1 };
  const missing = await readFilePreview(file);
  assert.match(missing.notice, /读取/);
  assert.ok(!missing.notice.includes(root));
  const broken = await readFilePreview({ ...file, bytes: Buffer.from("%PDF-1.4 bad") });
  assert.equal(broken.previewKind, "pdf");
  assert.match(broken.notice, /损坏/);
  assert.equal(broken.image, undefined);
  const outside = await readFilePreview({ ...file, bytes: twoPagePdf(), page: 3 });
  assert.match(outside.notice, /页码/);
  // The file can change after the caller measured it.
  await writeFile(file.absolutePath, "");
  await truncate(file.absolutePath, 128 * 1024 * 1024 + 1);
  const large = await readFilePreview(file);
  assert.match(large.notice, /128 MiB/);
});
