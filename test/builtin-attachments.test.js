import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { PNG } from "pngjs";
import { attachmentFormat } from "../dist/src/kit/attachments/formats.js";
import { attachmentPreview } from "../dist/src/kit/attachments/preview.js";
import { readAttachment } from "../dist/src/kit/attachments/reader.js";
import { readFilePreview } from "../dist/src/workspace/file-preview.js";
import { twoPagePdf } from "./fixtures/two-page-pdf.mjs";

const input = (name, bytes) => ({ absolutePath: name, file: attachmentFormat(name), bytes });
const options = { harnessRoot: "no-external-parser" };
const read = (file, extra) => readAttachment(file, { ...options, ...extra });

async function zip(files) {
  const archive = new JSZip();
  for (const [path, content] of Object.entries(files)) archive.file(path, content);
  return archive.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

test("only agents inspect compressed files, using the same built-in PDF and document readers", async () => {
  const word = await zip({
    "word/document.xml": '<w:document xmlns:w="doc"><w:p><w:r><w:t>测试</w:t></w:r></w:p></w:document>'
  });
  const file = input(
    "bundle.zip",
    await zip({ "notes/one.pdf": twoPagePdf(), "test.docx": word, "plain.txt": "hi", "nested.zip": word })
  );
  await assert.rejects(attachmentPreview(file, new URLSearchParams("entry=plain.txt")), /下载/);
  assert.equal((await read(file)).count, 4);
  assert.match((await read(file, { entry: "notes/one.pdf", page: 1 })).text, /中文/);
  const page = await read(file, { entry: "notes/one.pdf", render: true, page: 2, supportsImages: true });
  assert.equal(page.pages, 2);
  assert.equal(PNG.sync.read(Buffer.from(page.image, "base64")).width, 1600);
  assert.equal((await read(file, { entry: "plain.txt" })).text, "hi");
  assert.match((await read(file, { entry: "test.docx" })).text, /测试/);
  await assert.rejects(read(file, { entry: "nested.zip" }), /嵌套/);
  await assert.rejects(read(file, { entry: "../plain.txt" }), /不安全/);
});

test("Office extraction respects slide order, table boundaries, workbook names, formulas and cursors", async () => {
  const presentation = input(
    "slides.pptx",
    await zip({
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="s2"/><p:sldId r:id="s1"/></p:sldIdLst></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships><Relationship Id="s1" Target="slides/slide1.xml"/><Relationship Id="s2" Target="slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": '<a:p xmlns:a="a"><a:r><a:t>Last</a:t></a:r></a:p>',
      "ppt/slides/slide2.xml": '<a:p xmlns:a="a"><a:r><a:t>First</a:t></a:r></a:p>'
    })
  );
  const slide = await read(presentation, { page: 1 });
  assert.equal(slide.pages, 2);
  assert.match(slide.text, /First/);
  assert.doesNotMatch(slide.text, /Last/);
  await assert.rejects(read(presentation, { page: 3 }), /页码/);
  const p = await readFilePreview({
    ...options,
    ...presentation,
    name: "slides.pptx",
    size: presentation.bytes.length
  });
  assert.equal(p.previewKind, "office");
  assert.match(p.content, /First.*Last/s);
  const table = input(
    "report.docx",
    await zip({
      "word/document.xml":
        '<w:tbl xmlns:w="t"><w:tr><w:tc><w:p><w:t>A</w:t></w:p></w:tc><w:tc><w:p><w:t>B</w:t></w:p></w:tc></w:tr></w:tbl>'
    })
  );
  assert.match((await read(table)).text, /A\tB/);
  const sheet = input(
    "book.xlsx",
    await zip({
      "xl/workbook.xml":
        '<workbook xmlns:r="r"><sheets><sheet name="预算" r:id="sheet"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="sheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><r><t>甲</t></r><r><t>😀</t></r></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="4"><c r="A4" t="s"><v>0</v></c><c r="C4"><f>SUM(A1:A3)</f><v>3</v></c></row></sheetData></worksheet>'
    })
  );
  const doc = await read(sheet);
  assert.match(doc.text, /预算.*行 4.*甲😀\t\t=SUM\(A1:A3\)/s);
  const first = await read(sheet, { limit: doc.text.indexOf("😀") + 1 });
  assert.ok(first.text.endsWith("😀"));
  assert.equal(first.text + (await read(sheet, { offset: first.nextOffset })).text, doc.text);
  await assert.rejects(
    read(input("bad.docx", await zip({ "word/document.xml": "<!DOCTYPE doc><doc/>" }))),
    /声明|解析/
  );
});

test("Queen thumbnail uses a checked image, scales it and rejects corrupt data without an external decoder", async () => {
  const png = new PNG({ width: 512, height: 256 });
  png.data.fill(255);
  const image = input("photo.png", PNG.sync.write(png));
  const thumb = await read(image, { thumbnail: true, supportsImages: true });
  const decoded = PNG.sync.read(Buffer.from(thumb.image, "base64"));
  assert.deepEqual([decoded.width, decoded.height], [256, 128]);
  const result = await attachmentPreview(image, new URLSearchParams("thumbnail=1"));
  assert.equal(result.image, thumb.image);
  await assert.rejects(read(input("bad.heic", Buffer.from("bad")), { supportsImages: true }), /图片|文件/);
});

test("an archived image is decoded, bounded and checked before it is returned to the model", async () => {
  const png = new PNG({ width: 4096, height: 256 });
  png.data.fill(250);
  const file = input(
    "images.zip",
    await zip({ "large.png": PNG.sync.write(png), "bad.jpg": "not an image" })
  );
  const result = await read(file, { entry: "large.png", supportsImages: true });
  assert.equal(PNG.sync.read(Buffer.from(result.image, "base64")).width, 2048);
  await assert.rejects(read(file, { entry: "bad.jpg", supportsImages: true }), /图片|格式/);
  await assert.rejects(read(file, { entry: "large.png" }), /不支持图片/);
});
