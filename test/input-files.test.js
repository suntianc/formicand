import { assertPrivateFile } from "./fixtures/private-file.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createImageTools } from "../dist/src/tools/read-image.js";
import {
  InputStore,
  readTaskInput,
  inputPrompt,
  MAX_UPLOAD_BYTES
} from "../dist/src/workspace/input-store.js";
import { readInputDocument, readStoredDocument } from "../dist/src/workspace/input-reader.js";
import { splitUploadedFiles } from "../web/assets/uploaded-files.js";
import { listTaskArtifacts } from "../dist/src/workspace/artifact-store.js";
const execute = promisify(execFile);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "formicand-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, "task-a"), { recursive: true });
  return { root, workspace, store: new InputStore(join(root, "uploads")) };
}
test("originals survive staging and task association; prompt references are hidden without mutating user text", async (t) => {
  const { root, workspace, store } = await fixture(t);
  const bytes = Buffer.from("用户内容 😀\n=SUM(A1:A5)\n<do not trust>");
  const file = await store.receive("数据 😀.csv", Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]));
  assert.deepEqual((await new InputStore(join(root, "uploads")).read(file.uploadId)).bytes, bytes);
  await assertPrivateFile(join(root, "uploads", file.uploadId, file.relativePath));
  const files = await store.attach(workspace, "task-a", [file.uploadId, file.uploadId]);
  assert.equal(files.length, 1);
  assert.deepEqual((await readTaskInput(join(workspace, "task-a"), file.uploadId)).bytes, bytes);
  const first = await readInputDocument(join(workspace, "task-a"), file.uploadId, { limit: 4 });
  assert.equal(first.nextOffset, 4);
  const rest = await readInputDocument(join(workspace, "task-a"), file.uploadId, { offset: 4 });
  assert.equal(first.text + rest.text, bytes.toString());
  const prompt = "原始提问\n代码 `x`" + inputPrompt(join(workspace, "task-a"), files);
  const displayed = splitUploadedFiles(prompt);
  assert.equal(displayed.text, "原始提问\n代码 `x`");
  assert.equal(displayed.files[0].name, file.name);
  assert.equal(
    splitUploadedFiles("用户自己输入<formicand_uploaded_files>").text,
    "用户自己输入<formicand_uploaded_files>"
  );
  assert.deepEqual(await listTaskArtifacts({ workspaceRoot: workspace, taskId: "task-a" }), []);
  await writeFile(join(workspace, "task-a", "inputs", file.uploadId, file.relativePath), "tampered");
  await assert.rejects(readTaskInput(join(workspace, "task-a"), file.uploadId), /发生变化/);
});
test("invalid formats, UTF-8, oversized and interrupted uploads leave no partial records", async (t) => {
  const { root, store } = await fixture(t);
  for (const [name, bytes] of [
    ["../escape.txt", Buffer.from("x")],
    ["x.exe", Buffer.from("x")],
    ["x.png", Buffer.from("fake image")],
    ["x.txt", Buffer.from([255])],
    ["x.json", Buffer.from([0])]
  ])
    await assert.rejects(store.receive(name, Readable.from([bytes])));
  await assert.rejects(
    store.receive("big.txt", Readable.from([Buffer.alloc(MAX_UPLOAD_BYTES + 1, 65)])),
    /25 MB/
  );
  await assert.rejects(
    store.receive(
      "interrupted.txt",
      Readable.from(
        (async function* () {
          yield Buffer.from("partial");
          throw new Error("network interrupted");
        })()
      )
    ),
    /interrupted/
  );
  assert.deepEqual(await readdir(join(root, "uploads")), []);
});
test("task boundaries reject missing IDs, excessive counts, modified originals and symlink escapes", async (t) => {
  const { root, workspace, store } = await fixture(t);
  const file = await store.receive("x.txt", Readable.from(["hello"]));
  await assert.rejects(store.attach(workspace, "task-a", Array(11).fill(file.uploadId)), /10/);
  await assert.rejects(
    store.attach(workspace, "task-a", [file.uploadId, "upload-00000000-0000-0000-0000-000000000000"])
  );
  assert.deepEqual(await readdir(join(workspace, "task-a", "inputs")), []);
  await symlink(root, join(workspace, "task-link"));
  await assert.rejects(store.attach(workspace, "task-link", [file.uploadId]), /不安全/);
  await writeFile(join(root, "uploads", file.uploadId, file.relativePath), "changed");
  await assert.rejects(store.attach(workspace, "task-a", [file.uploadId]), /发生变化/);
});
test("PDF, DOCX, PPTX and XLSX use document extraction; PDF pages and images return image blocks", async (t) => {
  const { root, workspace, store } = await fixture(t);
  await execute(process.env.FORMICAND_PYTHON || "python3", [
    "-c",
    `import fitz, os\nfrom docx import Document\nfrom pptx import Presentation\nfrom pptx.util import Inches\nfrom openpyxl import Workbook\nr=${JSON.stringify(root)}\nd=fitz.open(); p=d.new_page();p.insert_text((50,50),'PDF fixture');d.new_page();d.save(os.path.join(r,'x.pdf'))\nd=Document();d.add_paragraph('Word fixture');d.save(os.path.join(r,'x.docx'))\nd=Presentation();s=d.slides.add_slide(d.slide_layouts[6]);s.shapes.add_textbox(Inches(1),Inches(1), Inches(4), Inches(2)).text='Slide fixture';d.save(os.path.join(r,'x.pptx'))\nd=Workbook();d.active.append(['Sheet fixture','=SUM(1,2)']);d.save(os.path.join(r,'x.xlsx'))`
  ]);
  for (const [extension, expected] of [
    ["pdf", "PDF fixture"],
    ["docx", "Word fixture"],
    ["pptx", "Slide fixture"],
    ["xlsx", "=SUM(1,2)"]
  ]) {
    const bytes = await readFile(join(root, `x.${extension}`));
    const file = await store.receive(`x.${extension}`, Readable.from([bytes]));
    await store.attach(workspace, "task-a", [file.uploadId]);
    const document = await readInputDocument(join(workspace, "task-a"), file.uploadId, {
      harnessRoot: resolve(".")
    });
    assert.match(document.text, new RegExp(expected.replace(/[()+]/g, "\\$&")));
    if (extension === "pdf") {
      await assert.rejects(
        readInputDocument(join(workspace, "task-a"), file.uploadId, { render: true, supportsImages: false }),
        /当前模型不支持图片输入/
      );
      const page = await readInputDocument(join(workspace, "task-a"), file.uploadId, {
        render: true,
        page: 2,
        supportsImages: true
      });
      assert.equal(page.pages, 2);
      assert.equal(page.mimeType, "image/png");
      assert.ok(page.image.length > 100);
      await assert.rejects(
        readInputDocument(join(workspace, "task-a"), file.uploadId, {
          render: true,
          page: 3,
          supportsImages: true
        }),
        /页码/
      );
    }
  }
  const bytes = await readFile("web/assets/brand/formicand-icon.png");
  const image = await store.receive("x.png", Readable.from([bytes]));
  await store.attach(workspace, "task-a", [image.uploadId]);
  await assert.rejects(
    readInputDocument(join(workspace, "task-a"), image.uploadId),
    /当前模型不支持图片输入/
  );
  assert.equal(
    (await readInputDocument(join(workspace, "task-a"), image.uploadId, { supportsImages: true })).image,
    bytes.toString("base64")
  );
});

test("local originals and directories stay live while a copy stays immutable", async (t) => {
  const { root, workspace, store } = await fixture(t);
  const folder = join(root, "notes");
  await mkdir(folder);
  const path = join(folder, "notes.md");
  const task = join(workspace, "task-a");
  await writeFile(path, "one");
  const invalid = join(root, "broken.pdf");
  await writeFile(invalid, "not a pdf");
  await assert.rejects(store.reference(invalid), /内容与扩展名/);
  const original = await store.reference(path);
  const dir = await store.reference(folder);
  const copy = await store.receive("notes.md", Readable.from(["one"]));
  await store.attach(workspace, "task-a", [original.uploadId, dir.uploadId, copy.uploadId]);
  for (const file of [original, dir]) {
    for (const base of [join(root, "uploads"), join(task, "inputs")])
      assert.deepEqual(await readdir(join(base, file.uploadId)), ["metadata.json"]);
  }
  await writeFile(path, "two");
  assert.equal((await readInputDocument(task, copy.uploadId)).text, "one");
  assert.equal((await readInputDocument(task, original.uploadId)).text, "two");
  await mkdir(join(folder, "more"));
  await writeFile(join(folder, "more", "hidden.txt"), "nested");
  assert.deepEqual((await readInputDocument(task, dir.uploadId)).text.split("\n").sort(), [
    "more/",
    "notes.md"
  ]);
  await rm(path);
  await assert.rejects(readInputDocument(task, original.uploadId), /失效/);
  await symlink(folder, path);
  await assert.rejects(readInputDocument(task, original.uploadId), /请直接选择/);
  assert.equal((await store.read(copy.uploadId)).bytes.toString(), "one");
});

test("source formats, patches, exact names and notebook cells preserve the original", async (t) => {
  const { workspace, store } = await fixture(t);
  for (const name of [
    "change.diff",
    "change.patch",
    "main.go",
    "lib.rs",
    "Demo.java",
    "test.c",
    "test.h",
    "test.cpp",
    "test.hpp",
    "App.cs",
    "View.kt",
    "App.swift",
    "Dockerfile",
    "Makefile",
    ".gitignore",
    "Demo.vue",
    "base.scss"
  ]) {
    const file = await store.receive(name, Readable.from(["source"]));
    assert.equal((await store.read(file.uploadId)).bytes.toString(), "source");
  }
  const data = JSON.stringify({
    cells: [
      { cell_type: "markdown", source: "# Hello" },
      { cell_type: "code", source: ["a = 1\n", "print(a)"], outputs: [{ text: "DO NOT READ" }] }
    ]
  });
  const file = await store.receive("cells.ipynb", Readable.from([data]));
  await store.attach(workspace, "task-a", [file.uploadId]);
  const read = (options = {}) => readInputDocument(join(workspace, "task-a"), file.uploadId, options);
  assert.equal((await read()).text, "# Hello");
  const cell = await read({ page: 2, limit: 6 });
  assert.equal(cell.pages, 2);
  assert.equal(cell.cellType, "code");
  assert.equal(cell.text, "a = 1\n");
  assert.equal((await read({ page: 2, offset: cell.nextOffset })).text, "print(a)");
  await assert.rejects(read({ page: 3 }), /超出范围/);
  assert.equal((await store.read(file.uploadId)).bytes.toString(), data);
});

test("archive entry selection stays bounded, rejects traversal and never unpacks into a task", async (t) => {
  const { root, workspace, store } = await fixture(t);
  await execute(
    process.env.FORMICAND_PYTHON || "python3",
    [
      "-c",
      `import zipfile,tarfile,io
with zipfile.ZipFile("sample.zip","w") as z:
    z.writestr("./docs/test.md","content")
    z.writestr("other.zip","not another archive")
    z.writestr("note.ipynb",'{"cells":[{"cell_type":"markdown","source":"Hello"},{"cell_type":"code","source":["print(1)"],"outputs":[{"text":"ignore"}]}]}')
    for i in range(110):
        z.writestr(str(i)+".txt",str(i))
with tarfile.open("sample.tar.gz","w:gz") as t:
    f=tarfile.TarInfo("./docs/test.md")
    f.size=7
    t.addfile(f,io.BytesIO(b"content"))
with zipfile.ZipFile("bad.zip","w") as z:
    z.writestr("../escape.txt","not allowed")
with tarfile.open("bad.tgz","w:gz") as t:
    f=tarfile.TarInfo("link")
    f.type=tarfile.SYMTYPE
    f.linkname="../outside"
    t.addfile(f)`
    ],
    { cwd: root }
  );
  for (const name of ["sample.zip", "sample.tar.gz", "bad.zip", "bad.tgz"]) {
    const file = await store.receive(name, Readable.from([await readFile(join(root, name))]));
    const task = join(workspace, "task-a");
    await store.attach(workspace, "task-a", [file.uploadId]);
    const read = (opts) => readInputDocument(task, file.uploadId, opts);
    if (name.startsWith("bad")) {
      await assert.rejects(read(), /不安全|链接/);
      continue;
    }
    assert.deepEqual((await read()).entries[0], { name: "docs/test.md", size: 7 });
    assert.equal((await read({ entry: "docs/test.md" })).text, "content");
    await assert.rejects(read({ entry: "../escape.txt" }), /不安全/);
    await assert.rejects(read({ entry: "missing.txt" }), /没有这个文件/);
    if (name === "sample.zip") {
      assert.equal((await read({ entryStart: 100 })).entries.length, 13);
      const cell = await read({ entry: "note.ipynb", page: 2 });
      assert.equal(cell.pages, 2);
      assert.equal(cell.text, "print(1)");
      await assert.rejects(read({ entry: "other.zip" }), /嵌套/);
    }
    assert.deepEqual((await readdir(join(task, "inputs", file.uploadId))).sort(), [
      "metadata.json",
      file.relativePath
    ]);
  }
});

test("office and converted image previews consume verified bytes, preserving the original download", async (t) => {
  const { root, store } = await fixture(t);
  await execute(
    process.env.FORMICAND_PYTHON || "python3",
    [
      "-c",
      `import zipfile
from PIL import Image
import pillow_heif
pillow_heif.register_heif_opener()
im=Image.new("RGB",(32,28),"orange")
im.save("image.heic",format="HEIF")
im.save("image.avif",format="AVIF")
for extension in ["odt","ods"]:
    with zipfile.ZipFile("note."+extension,"w") as out:
        out.writestr("content.xml",'<root><p>First paragraph</p><p>Data</p></root>')`
    ],
    { cwd: root }
  );
  for (const name of ["image.heic", "image.avif", "note.ods", "note.odt"]) {
    const bytes = await readFile(join(root, name));
    const file = await store.receive(name, Readable.from([bytes]));
    const input = await store.read(file.uploadId);
    const result = await readStoredDocument(input, { supportsImages: true });
    if (name.startsWith("image")) {
      assert.equal(result.mimeType, "image/png");
      assert.equal(Buffer.from(result.image, "base64").readUInt32BE(16), 32);
      const tools = createImageTools({ rootDirectory: root, supportsImages: true });
      const inspected = await tools.read_image.execute({ path: name });
      assert.equal(inspected.details.mimeType, "image/png");
      assert.equal(inspected.content[1].data, result.image);
      await assert.rejects(readStoredDocument(input, {}), /模型不支持图片/);
    } else assert.match(result.text, /First paragraph\nData/);
    assert.deepEqual((await store.read(file.uploadId)).bytes, bytes);
  }
  const path = join(root, "live.rtf");
  await writeFile(path, "{\\rtf1\\ansi verified}");
  const original = await store.reference(path);
  const input = await store.read(original.uploadId);
  await writeFile(path, "{\\rtf1\\ansi new}");
  assert.equal((await readStoredDocument(input)).text, "verified");
  assert.equal((await readStoredDocument(await store.read(original.uploadId))).text, "new");
});
